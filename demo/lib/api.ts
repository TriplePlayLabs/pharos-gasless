// The demo's JSON API, with every chain action injected. It never sees a private key from the browser:
// the browser sends addresses, a signed activation proof, a signed grant (session mode) and the 0x53
// transaction it signed. The server prepares the exact call for each sender and relays nothing else.
// That relay check keeps the demo's own budget honest; it is not the security boundary. The contract is:
// it pays only for allowlisted calls with a valid voucher, within the quota holder's budget.
// Responses are { ok: true, data } or { ok: false, error }; errors never carry internals.
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import { errorText } from '../../cli/lib/config.ts';
import { decodeSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';
import type { Grant } from '../../cli/lib/v2.ts';
import { pingCall } from './calls.ts';
import { BusyError, createSerialLock, type Limits } from './limits.ts';
import { verifyActivation } from './proof.ts';
import { grantJson, makeGrant, sessionCall, type SessionSetup } from './session.ts';
import {
  ClientError,
  type ApiRequest,
  type ApiResponse,
  type ChainDeps,
  type DemoConfig,
  type Mode,
  type PreparedCall,
  type QuotaState,
} from './types.ts';

export { ClientError } from './types.ts';
export type { ApiRequest, ApiResponse, ChainDeps, DemoConfig } from './types.ts';

interface Stage {
  readonly mode: Mode;
  readonly holder: Address;
  readonly sender: Address;
  readonly createdAt: number;
  readonly step: 'activated' | 'granted' | 'vouchered' | 'sent';
  readonly grant?: Grant;
  readonly call?: PreparedCall;
  readonly payerData?: Hex;
  readonly voucherExpiresAt?: number;
  readonly reservedWei?: bigint;
  readonly reservedAt?: number;
  readonly hash?: Hex;
}

const MAX_RAW_HEX_CHARS = 8_192;
const AVAILABILITY_CACHE_MS = 15_000;
const REPORT_CACHE_MS = 60_000;
const SENT_KEEP_MS = 60 * 60_000;
const MAX_QUEUED_WRITES = 8;

export const DISABLED_MESSAGE = 'The demo is paused by its operator. Please try again later.';
export const LOW_VAULT_MESSAGE =
  'The sponsor’s gas vault is running low, so the demo is not taking new transactions right now. Please try again later.';
export const WITHDRAWAL_MESSAGE = 'The sponsor’s gas vault is being withdrawn, so the demo is paused.';
export const POOL_FULL_MESSAGE = 'The sponsor has no quota left for new wallets right now. Please try again later.';
export const PROTECTED_MESSAGE = 'This demo only activates new wallets made for it.';
export const HAS_QUOTA_MESSAGE = 'This wallet already has a quota. The demo only activates new wallets.';
export const BUSY_MESSAGE = 'The demo is busy. Please try again in a moment.';

const ok = (data: unknown): ApiResponse => ({ status: 200, body: { ok: true, data } });
const keyOf = (a: Address): string => a.toLowerCase();
const isFresh = (q: QuotaState): boolean =>
  q.txLimit === 0 && q.txUsed === 0 && q.budgetWei === 0n && q.spentWei === 0n && q.lastSponsoredAt === 0;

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

function hexField(body: unknown, name: string, maxChars: number): Hex {
  const value = bodyField(body, name);
  if (typeof value !== 'string' || !isHex(value) || value.length > maxChars) {
    throw new ClientError(400, `\`${name}\` must be hex.`);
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

export interface ApiOptions {
  /** Session mode, when the deployment has a forwarder (v2 only). */
  readonly session?: SessionSetup;
}

export function createApi(cfg: DemoConfig, chain: ChainDeps, limits: Limits, opts: ApiOptions = {}) {
  const stages = new Map<string, Stage>();
  const sentAt = new Map<string, number>();
  const reports = new Map<string, { at: number; answer: Promise<ApiResponse> }>();
  const serial = createSerialLock(MAX_QUEUED_WRITES);
  const inFlight = new Set<string>();
  const holdersInFlight = new Set<string>();
  const modes = new Map<string, Mode>([['plain', 'plain']]);
  if (opts.session) modes.set('session', 'session');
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
      counter: cfg.counter,
      policy: cfg.policy,
      explorer: cfg.explorer,
      available: reason === null,
      unavailableReason: reason,
      modes: [...modes.keys()],
      quota: { txLimit: cfg.quota.txLimit, budgetWei: `${cfg.quota.budgetWei}` },
      ...cfg.publicInfo,
    });
  }

  function modeOf(body: unknown): Mode {
    const raw = bodyField(body, 'mode') ?? 'plain';
    const mode = typeof raw === 'string' ? modes.get(raw) : undefined;
    if (!mode) throw new ClientError(400, `\`mode\` must be one of: ${[...modes.keys()].join(', ')}.`);
    return mode;
  }

  /** The holder signs the request; in session mode the session key signs the same message too. */
  async function requireProof(body: unknown, mode: Mode, holder: Address, sender: Address): Promise<void> {
    const issuedAt = bodyField(body, 'issuedAt');
    const domain = bodyField(body, 'domain');
    if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt)) {
      throw new ClientError(400, '`issuedAt` must be the signing time in Unix seconds.');
    }
    if (typeof domain !== 'string' || domain.length > 253) throw new ClientError(400, '`domain` must be a host name.');
    const request = { domain, holder, sender, chainId: cfg.chainId, issuedAt };
    const nowSeconds = Math.floor(chain.now() / 1000);
    const signers: [Address, Hex][] = [[holder, hexField(body, 'proof', 300)]];
    if (mode === 'session') signers.push([sender, hexField(body, 'senderProof', 300)]);
    for (const [signer, signature] of signers) {
      if (!(await verifyActivation(request, signer, signature, nowSeconds, cfg.proofDomains))) {
        throw new ClientError(
          401,
          'The activation request is not signed by these keys for this site, or it is too old.',
        );
      }
    }
  }

  /**
   * Runs `task` for one sender at a time. The marker is set synchronously, before the first await, so
   * parallel requests for the same key cannot both pass the stage checks and reserve twice.
   */
  async function exclusive<T>(sender: Address, holder: Address, task: () => Promise<T>): Promise<T> {
    const key = keyOf(sender);
    if (inFlight.has(key)) throw new ClientError(409, 'A request for this wallet is already running. Wait for it.');
    inFlight.add(key);
    holdersInFlight.add(keyOf(holder));
    try {
      return await task();
    } finally {
      inFlight.delete(key);
      holdersInFlight.delete(keyOf(holder));
    }
  }

  /** Runs inside the write queue, so the pool and quota checks see the state the writes will change. */
  async function activateNow(holder: Address, sender: Address): Promise<{ activationTx: Hex | null; quotaTx: Hex }> {
    await requireAvailable(true);
    const pool = await chain.pool();
    const managerFull = pool.managerLeftWei !== undefined && pool.managerLeftWei < cfg.quota.budgetWei;
    if (managerFull || pool.totalAllocatedWei + cfg.quota.budgetWei > pool.poolCapWei) {
      throw new ClientError(503, POOL_FULL_MESSAGE);
    }
    if (!isFresh(await chain.quotaOf(holder))) throw new ClientError(409, HAS_QUOTA_MESSAGE);
    const activationTx = (await chain.accountExists(sender)) ? null : await chain.activate(sender);
    const quotaTx = await chain.grantQuota(holder);
    return { activationTx, quotaTx };
  }

  async function activate(body: unknown, client: string): Promise<ApiResponse> {
    const mode = modeOf(body);
    const sender = addressField(body, 'address');
    const holder = mode === 'session' ? addressField(body, 'account') : sender;
    if (mode === 'session' && holder === sender) {
      throw new ClientError(400, 'The main wallet and the session key must be different keys.');
    }
    if (cfg.protectedAddresses.has(keyOf(holder)) || cfg.protectedAddresses.has(keyOf(sender))) {
      throw new ClientError(403, PROTECTED_MESSAGE);
    }
    return exclusive(sender, holder, async () => {
      if (stages.has(keyOf(sender))) throw new ClientError(409, 'This key was already activated. Start over.');
      await requireProof(body, mode, holder, sender);
      return activateChecked(mode, holder, sender, client);
    });
  }

  async function activateChecked(mode: Mode, holder: Address, sender: Address, client: string): Promise<ApiResponse> {
    const verdict = limits.takeActivation(holder, client);
    if (!verdict.ok) throw new ClientError(429, verdict.reason);
    try {
      const txs = await serial(() => activateNow(holder, sender));
      stages.set(keyOf(sender), { mode, holder, sender, createdAt: chain.now(), step: 'activated' });
      return ok({
        address: sender,
        account: holder,
        existedBefore: txs.activationTx === null,
        ...txs,
        quota: {
          txLimit: cfg.quota.txLimit,
          budgetWei: `${cfg.quota.budgetWei}`,
        },
      });
    } catch (err) {
      limits.releaseActivation(holder);
      throw err;
    }
  }

  function stageOf(sender: Address): Stage {
    const stage = stages.get(keyOf(sender));
    if (!stage) throw new ClientError(409, 'Activate this wallet first.');
    if (stage.step === 'sent') throw new ClientError(409, 'This wallet has already sent its sponsored transaction.');
    return stage;
  }

  function grant(body: unknown): ApiResponse {
    if (!opts.session) throw new ClientError(404, 'Session mode is not available on this server.');
    const sender = addressField(body, 'address');
    const stage = stageOf(sender);
    if (stage.mode !== 'session') throw new ClientError(409, 'This wallet was activated without a session key.');
    if (stage.step === 'vouchered') throw new ClientError(409, 'This session key already holds a voucher.');
    const g = makeGrant(cfg, stage.holder, sender, opts.session, chain.now());
    stages.set(keyOf(sender), { ...stage, step: 'granted', grant: g });
    return ok({ typedData: grantJson(g, opts.session, cfg.chainId) });
  }

  async function prepare(stage: Stage, body: unknown): Promise<PreparedCall> {
    if (stage.mode === 'plain') return { to: cfg.counter, data: pingCall() };
    if (!opts.session || !stage.grant) throw new ClientError(409, 'Ask for a grant first.');
    return sessionCall(stage.grant, hexField(body, 'signature', 300), opts.session, cfg.chainId);
  }

  async function buildFields(sender: Address, call: PreparedCall, nowMs: number) {
    const nonce = BigInt(nowMs);
    const expiry = BigInt(Math.floor(nowMs / 1000) + cfg.voucherTtlSeconds);
    const payerData = await chain.issueVoucher({
      sender,
      target: call.to,
      data: call.data,
      gasLimit: cfg.gasLimit,
      maxFeePerGas: cfg.maxFeePerGas,
      nonce,
      expiry,
    });
    const fields: SponsoredTxFields = {
      chainId: BigInt(cfg.chainId),
      nonce: await chain.nonceOf(sender),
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
    return { fields, nonce, expiry };
  }

  async function voucher(body: unknown): Promise<ApiResponse> {
    const sender = addressField(body, 'address');
    const holder = stages.get(keyOf(sender))?.holder ?? sender;
    return exclusive(sender, holder, () => voucherFor(sender, body));
  }

  async function voucherFor(sender: Address, body: unknown): Promise<ApiResponse> {
    const stage = stageOf(sender);
    if (stage.step === 'vouchered') {
      throw new ClientError(409, 'This wallet already holds an unused voucher. Send it, or wait until it expires.');
    }
    const call = await prepare(stage, body);
    // The cached availability gates the limiter; the fresh vault read happens only once a voucher is taken.
    await requireAvailable(false);
    const nowMs = chain.now();
    const reservedWei = cfg.gasLimit * cfg.maxFeePerGas;
    const verdict = limits.takeVoucher(sender, reservedWei);
    if (!verdict.ok) throw new ClientError(429, verdict.reason);
    try {
      await requireAvailable(true);
      const { fields, nonce, expiry } = await buildFields(sender, call, nowMs);
      const willPay = await chain.simulate(fields, sender);
      if (!willPay.accepted) throw new ClientError(409, `The sponsor would refuse this request: ${willPay.detail}.`);
      stages.set(keyOf(sender), {
        ...stage,
        step: 'vouchered',
        call,
        payerData: fields.payerData,
        voucherExpiresAt: Number(expiry) * 1000,
        reservedWei,
        reservedAt: nowMs,
      });
      return ok({
        voucher: { nonce: `${nonce}`, expiry: `${expiry}`, bytes: (fields.payerData.length - 2) / 2 },
        fields: fieldsJson(fields),
        willPay: willPay.detail,
      });
    } catch (err) {
      limits.releaseVoucher(reservedWei, nowMs);
      throw err;
    }
  }

  async function send(body: unknown): Promise<ApiResponse> {
    const raw = hexField(body, 'raw', MAX_RAW_HEX_CHARS);
    let tx: Awaited<ReturnType<typeof decodeSponsoredTx>>;
    try {
      tx = await decodeSponsoredTx(raw);
    } catch {
      throw new ClientError(400, 'That is not a valid signed 0x53 transaction.');
    }
    const decoded = tx;
    return exclusive(tx.sender, stages.get(keyOf(tx.sender))?.holder ?? tx.sender, () => sendDecoded(decoded, raw));
  }

  async function sendDecoded(tx: Awaited<ReturnType<typeof decodeSponsoredTx>>, raw: Hex): Promise<ApiResponse> {
    const stage = stages.get(keyOf(tx.sender));
    if (!stage || stage.step !== 'vouchered' || !stage.call || !stage.payerData) {
      throw new ClientError(409, 'Ask for a voucher for this wallet first.');
    }
    const expected =
      tx.chainId === BigInt(cfg.chainId) &&
      tx.payer === cfg.sponsor &&
      tx.to === stage.call.to &&
      tx.data.toLowerCase() === stage.call.data.toLowerCase() &&
      tx.value === 0n &&
      tx.gasLimit === cfg.gasLimit &&
      tx.maxFeePerGas === cfg.maxFeePerGas &&
      tx.payerData.toLowerCase() === stage.payerData.toLowerCase();
    if (!expected) throw new ClientError(400, 'This server relays only the call it prepared, with its voucher.');
    await requireAvailable(false);
    const result = await serial(() => chain.broadcast(raw));
    if (!result.admitted) throw new ClientError(502, `The node refused the transaction: ${result.error}`);
    stages.set(keyOf(tx.sender), { ...stage, step: 'sent', hash: result.hash });
    sentAt.set(result.hash.toLowerCase(), chain.now());
    return ok({ hash: result.hash, status: result.status, block: `${result.block}` });
  }

  async function fetchReport(hash: Hex): Promise<ApiResponse> {
    const a = await chain.report(hash);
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

  /** One report per hash per minute; everyone asking within that minute gets the same answer. */
  function report(query: URLSearchParams): Promise<ApiResponse> {
    const hash = query.get('hash') ?? '';
    const k = hash.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(k) || !sentAt.has(k)) {
      throw new ClientError(404, 'This server reports only on transactions it sent.');
    }
    const t = chain.now();
    const hit = reports.get(k);
    if (hit && t - hit.at < REPORT_CACHE_MS) return hit.answer;
    const answer = fetchReport(hash as Hex);
    reports.set(k, { at: t, answer });
    answer.catch(() => reports.delete(k));
    return answer;
  }

  async function expire(k: string, s: Stage): Promise<void> {
    stages.delete(k);
    if (s.reservedWei !== undefined && s.reservedAt !== undefined && s.step === 'vouchered') {
      limits.releaseVoucher(s.reservedWei, s.reservedAt);
    }
    try {
      await serial(() => chain.expireQuota(s.holder));
    } catch (err) {
      console.error(`demo sweep: could not expire ${s.holder}: ${errorText(err)}`);
    }
  }

  /** Releases what expired: unsent vouchers' budget, then quotas of wallets that never sent. */
  async function sweep(): Promise<void> {
    const t = chain.now();
    for (const [k, s] of [...stages]) {
      if (s.step === 'sent') {
        if (t - s.createdAt > SENT_KEEP_MS && s.hash) {
          stages.delete(k);
          sentAt.delete(s.hash.toLowerCase());
          reports.delete(s.hash.toLowerCase());
        }
      } else if (t - s.createdAt > cfg.activationTtlSeconds * 1000) {
        await expire(k, s);
      } else if (s.step === 'vouchered' && (s.voucherExpiresAt ?? 0) < t) {
        if (s.reservedWei !== undefined && s.reservedAt !== undefined)
          limits.releaseVoucher(s.reservedWei, s.reservedAt);
        stages.set(k, { mode: s.mode, holder: s.holder, sender: s.sender, createdAt: s.createdAt, step: 'activated' });
      }
    }
  }

  /**
   * Quotas the manager gave that this process no longer tracks (lost in a restart) and that were never
   * used: expire them. Holders with a live stage or a request in flight are left to the sweep.
   */
  async function recover(holders: readonly Address[]): Promise<void> {
    const tracked = new Set([...stages.values()].map((s) => keyOf(s.holder)));
    for (const holder of holders) {
      if (tracked.has(keyOf(holder)) || holdersInFlight.has(keyOf(holder))) continue;
      const q = await chain.quotaOf(holder);
      if (q.txUsed === 0 && q.budgetWei > 0n)
        await expire(keyOf(holder), { mode: 'plain', holder, sender: holder, createdAt: 0, step: 'activated' });
    }
  }

  async function handle(req: ApiRequest): Promise<ApiResponse> {
    try {
      if (req.method === 'GET' && req.path === '/api/config') return await config();
      if (req.method === 'POST' && req.path === '/api/activate') return await activate(req.body, req.client);
      if (req.method === 'POST' && req.path === '/api/grant') return grant(req.body);
      if (req.method === 'POST' && req.path === '/api/voucher') return await voucher(req.body);
      if (req.method === 'POST' && req.path === '/api/send') return await send(req.body);
      if (req.method === 'GET' && req.path === '/api/report') return await report(req.query);
      return { status: 404, body: { ok: false, error: 'Not found.' } };
    } catch (err) {
      if (err instanceof ClientError) return { status: err.status, body: { ok: false, error: err.message } };
      if (err instanceof BusyError) return { status: 503, body: { ok: false, error: BUSY_MESSAGE } };
      console.error(`demo api ${req.method} ${req.path}: ${errorText(err)}`);
      return { status: 500, body: { ok: false, error: 'Something went wrong on the server. Please try again.' } };
    }
  }

  return { handle, sweep, recover };
}
