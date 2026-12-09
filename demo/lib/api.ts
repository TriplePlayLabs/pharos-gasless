// The demo's JSON API, with every chain action injected. It never sees a private key from the browser:
// the browser sends only addresses, a signed grant (session mode) and the 0x53 transaction it signed.
// The server prepares the exact call (target and calldata) for each wallet and relays nothing else.
// Responses are { ok: true, data } or { ok: false, error }; errors never carry internals.
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import type { Attribution } from '../../cli/lib/attribution.ts';
import { selectorOf } from '../../cli/lib/sponsorship.ts';
import { decodeSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';
import type { Limits } from './limits.ts';

export interface VaultReading {
  readonly lockedWei: bigint;
  readonly waterLevelWei: bigint;
  readonly pendingWithdrawalWei: bigint;
}

export interface ChainDeps {
  readonly vault: () => Promise<VaultReading>;
  readonly pool: () => Promise<{ totalAllocatedWei: bigint; poolCapWei: bigint }>;
  readonly accountExists: (address: Address) => Promise<boolean>;
  /** Funder sends 1 wei so the account exists in state (otherwise the node answers errcode 80004). */
  readonly activate: (address: Address) => Promise<Hex>;
  /** Owner reserves a quota for the address with setAccount. */
  readonly setQuota: (address: Address, txLimit: number, budgetWei: bigint) => Promise<Hex>;
  readonly nonceOf: (address: Address) => Promise<bigint>;
  readonly issueVoucher: (
    sender: Address,
    target: Address,
    selector: Hex,
    nonce: bigint,
    expiry: bigint,
  ) => Promise<Hex>;
  readonly simulate: (fields: SponsoredTxFields, sender: Address) => Promise<{ accepted: boolean; detail: string }>;
  readonly broadcast: (
    raw: Hex,
  ) => Promise<
    { admitted: true; hash: Hex; status: 'success' | 'reverted'; block: bigint } | { admitted: false; error: string }
  >;
  readonly report: (hash: Hex) => Promise<Attribution>;
  readonly now: () => number;
}

/** The call a wallet may send, prepared by the server. `extra` is returned to the page as is. */
export interface PreparedCall {
  readonly to: Address;
  readonly data: Hex;
  readonly extra?: Record<string, unknown>;
}

/** Builds the call for one wallet from the request body; throws a ClientError when the body is wrong. */
export type CallPreparer = (sender: Address, body: unknown) => Promise<PreparedCall>;

export interface DemoConfig {
  readonly chainId: number;
  readonly sponsor: Address;
  readonly explorer: string;
  readonly disabled: boolean;
  readonly minHeadroomWei: bigint;
  readonly quota: { readonly txLimit: number; readonly budgetWei: bigint };
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly voucherTtlSeconds: number;
  /** Shown to the page by /api/config, e.g. the demo counter and the session forwarder. */
  readonly publicInfo: Record<string, unknown>;
}

export interface ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  /** The client's address as far as the trusted proxies vouch for it (see settings.clientAddress). */
  readonly client: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly body: { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string };
}

/** An error whose message is safe to show to the user. */
export class ClientError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Stage =
  | { readonly step: 'activated' }
  | { readonly step: 'vouchered'; readonly call: PreparedCall; readonly payerData: Hex }
  | { readonly step: 'sent'; readonly hash: Hex };

const MAX_RAW_HEX_CHARS = 8_192;
const AVAILABILITY_CACHE_MS = 15_000;

export const DISABLED_MESSAGE = 'The demo is paused by its operator. Please try again later.';
export const LOW_VAULT_MESSAGE =
  'The sponsor’s gas vault is running low, so the demo is not taking new transactions right now. Please try again later.';
export const WITHDRAWAL_MESSAGE = 'The sponsor’s gas vault is being withdrawn, so the demo is paused.';

const ok = (data: unknown): ApiResponse => ({ status: 200, body: { ok: true, data } });

export function bodyField(body: unknown, name: string): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ClientError(400, 'Send a JSON object.');
  }
  return (body as Record<string, unknown>)[name];
}

export function addressField(body: unknown, name: string): Address {
  const value = bodyField(body, name);
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
    throw new ClientError(400, `\`${name}\` must be a 0x-prefixed 20-byte address.`);
  }
  return getAddress(value);
}

function rawFrom(body: unknown): Hex {
  const value = bodyField(body, 'raw');
  if (typeof value !== 'string' || !isHex(value) || value.length > MAX_RAW_HEX_CHARS) {
    throw new ClientError(400, '`raw` must be a signed 0x53 transaction in hex.');
  }
  return value;
}

const fieldsJson = (f: SponsoredTxFields): Record<string, unknown> => ({
  ...f,
  chainId: `${f.chainId}`,
  nonce: `${f.nonce}`,
  maxPriorityFeePerGas: `${f.maxPriorityFeePerGas}`,
  maxFeePerGas: `${f.maxFeePerGas}`,
  gasLimit: `${f.gasLimit}`,
  value: `${f.value}`,
});

export function createApi(
  cfg: DemoConfig,
  chain: ChainDeps,
  limits: Limits,
  preparers: Readonly<Record<string, CallPreparer>>,
) {
  const stages = new Map<Address, Stage>();
  const sentHashes = new Set<string>();
  let cached: { at: number; reason: string | null } | undefined;

  /** Why the demo cannot take new requests now, or null. Vault reads are cached for 15 s. */
  async function unavailableReason(fresh = false): Promise<string | null> {
    if (cfg.disabled) return DISABLED_MESSAGE;
    const t = chain.now();
    if (!fresh && cached && t - cached.at < AVAILABILITY_CACHE_MS) return cached.reason;
    const v = await chain.vault();
    const reason =
      v.pendingWithdrawalWei > 0n
        ? WITHDRAWAL_MESSAGE
        : v.lockedWei - v.waterLevelWei < cfg.minHeadroomWei
          ? LOW_VAULT_MESSAGE
          : null;
    cached = { at: t, reason };
    return reason;
  }

  async function requireAvailable(fresh: boolean): Promise<void> {
    const reason = await unavailableReason(fresh);
    if (reason) throw new ClientError(503, reason);
  }

  async function config(): Promise<ApiResponse> {
    const reason = await unavailableReason();
    return ok({
      chainId: cfg.chainId,
      sponsor: cfg.sponsor,
      explorer: cfg.explorer,
      available: reason === null,
      unavailableReason: reason,
      modes: Object.keys(preparers),
      ...cfg.publicInfo,
    });
  }

  async function activate(body: unknown, client: string): Promise<ApiResponse> {
    const address = addressField(body, 'address');
    await requireAvailable(true);
    const pool = await chain.pool();
    if (pool.totalAllocatedWei + cfg.quota.budgetWei > pool.poolCapWei) {
      throw new ClientError(503, 'The sponsor has no unreserved quota left for new wallets.');
    }
    const verdict = limits.takeActivation(address, client);
    if (!verdict.ok) throw new ClientError(429, verdict.reason);
    let activationTx: Hex | null = null;
    try {
      if (!(await chain.accountExists(address))) activationTx = await chain.activate(address);
    } catch (err) {
      limits.releaseActivation(address);
      throw err;
    }
    const quotaTx = await chain.setQuota(address, cfg.quota.txLimit, cfg.quota.budgetWei);
    stages.set(address, { step: 'activated' });
    return ok({
      address,
      existedBefore: activationTx === null,
      activationTx,
      quotaTx,
      quota: { txLimit: cfg.quota.txLimit, budgetWei: `${cfg.quota.budgetWei}` },
    });
  }

  async function voucher(body: unknown): Promise<ApiResponse> {
    const address = addressField(body, 'address');
    const mode = bodyField(body, 'mode') ?? 'plain';
    const prepare = typeof mode === 'string' ? preparers[mode] : undefined;
    if (!prepare) throw new ClientError(400, `\`mode\` must be one of: ${Object.keys(preparers).join(', ')}.`);
    const stage = stages.get(address);
    if (!stage) throw new ClientError(409, 'Activate this wallet first.');
    if (stage.step === 'sent') throw new ClientError(409, 'This wallet has already sent its sponsored transaction.');
    await requireAvailable(true);
    const call = await prepare(address, body);
    const verdict = limits.takeVoucher(address, cfg.gasLimit * cfg.maxFeePerGas);
    if (!verdict.ok) throw new ClientError(429, verdict.reason);

    const voucherNonce = BigInt(chain.now());
    const expiry = BigInt(Math.floor(chain.now() / 1000) + cfg.voucherTtlSeconds);
    const payerData = await chain.issueVoucher(address, call.to, selectorOf(call.data), voucherNonce, expiry);
    const fields: SponsoredTxFields = {
      chainId: BigInt(cfg.chainId),
      nonce: await chain.nonceOf(address),
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: cfg.maxFeePerGas,
      gasLimit: cfg.gasLimit,
      to: call.to,
      value: 0n,
      data: call.data,
      accessList: [],
      payer: cfg.sponsor,
      payerData,
    };
    const willPay = await chain.simulate(fields, address);
    if (!willPay.accepted) throw new ClientError(409, `The sponsor would refuse this request: ${willPay.detail}.`);
    stages.set(address, { step: 'vouchered', call, payerData });
    return ok({
      voucher: { nonce: `${voucherNonce}`, expiry: `${expiry}`, bytes: (payerData.length - 2) / 2 },
      fields: fieldsJson(fields),
      willPay: willPay.detail,
      ...(call.extra ?? {}),
    });
  }

  async function send(body: unknown): Promise<ApiResponse> {
    const raw = rawFrom(body);
    let tx: Awaited<ReturnType<typeof decodeSponsoredTx>>;
    try {
      tx = await decodeSponsoredTx(raw);
    } catch {
      throw new ClientError(400, 'That is not a valid signed 0x53 transaction.');
    }
    const stage = stages.get(tx.sender);
    if (!stage || stage.step !== 'vouchered') throw new ClientError(409, 'Ask for a voucher for this wallet first.');
    const expected =
      tx.chainId === BigInt(cfg.chainId) &&
      tx.payer === cfg.sponsor &&
      tx.to === stage.call.to &&
      tx.data.toLowerCase() === stage.call.data.toLowerCase() &&
      tx.value === 0n &&
      tx.gasLimit <= cfg.gasLimit &&
      tx.maxFeePerGas <= cfg.maxFeePerGas &&
      tx.payerData.toLowerCase() === stage.payerData.toLowerCase();
    if (!expected) throw new ClientError(400, 'This server relays only the call it prepared, with its voucher.');
    await requireAvailable(false);
    const result = await chain.broadcast(raw);
    if (!result.admitted) throw new ClientError(502, `The node refused the transaction: ${result.error}`);
    stages.set(tx.sender, { step: 'sent', hash: result.hash });
    sentHashes.add(result.hash.toLowerCase());
    return ok({ hash: result.hash, status: result.status, block: `${result.block}` });
  }

  async function report(query: URLSearchParams): Promise<ApiResponse> {
    const hash = query.get('hash') ?? '';
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash) || !sentHashes.has(hash.toLowerCase())) {
      throw new ClientError(404, 'This server reports only on transactions it sent.');
    }
    const a = await chain.report(hash as Hex);
    return ok({
      hash: a.hash,
      block: a.block,
      status: a.status,
      sender: a.sender,
      payer: a.designatedPayer,
      gasUsed: a.gasUsed,
      feeWei: a.feeWei,
      senderBalanceBefore: a.senderBalanceBefore,
      senderBalanceAfter: a.senderBalanceAfter,
      senderPaidWei: a.senderFeeChargedWei,
      vaultPaidWei: a.vault ? `${-BigInt(a.vault.deltaWei)}` : '0',
      vaultBefore: a.vault?.lockedBefore ?? null,
      vaultAfter: a.vault?.lockedAfter ?? null,
      settlementMatches: a.vault?.settlementMatches ?? false,
      paidBy: a.paidBy,
    });
  }

  return async function handle(req: ApiRequest): Promise<ApiResponse> {
    try {
      if (req.method === 'GET' && req.path === '/api/config') return await config();
      if (req.method === 'POST' && req.path === '/api/activate') return await activate(req.body, req.client);
      if (req.method === 'POST' && req.path === '/api/voucher') return await voucher(req.body);
      if (req.method === 'POST' && req.path === '/api/send') return await send(req.body);
      if (req.method === 'GET' && req.path === '/api/report') return await report(req.query);
      return { status: 404, body: { ok: false, error: 'Not found.' } };
    } catch (err) {
      if (err instanceof ClientError) return { status: err.status, body: { ok: false, error: err.message } };
      console.error(`demo api ${req.method} ${req.path}: ${err instanceof Error ? err.message : String(err)}`);
      return { status: 500, body: { ok: false, error: 'Something went wrong on the server. Please try again.' } };
    }
  };
}
