// Preflight, sign and broadcast 0x53 sponsored transactions, and send ordinary ones.
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionResult,
  formatEther,
  formatGwei,
  getAddress,
  numberToHex,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';

import { quotaGuardAbi, reasonName, registryAbi, sponsorAbi } from './abi.ts';
import {
  ATLANTIC_CHAIN_ID,
  MAX_GAS_PER_TX,
  MAX_TXS_PER_BLOCK,
  SPONSOR_REGISTRY,
  errorText,
  redact,
  type SignerKey,
} from './config.ts';
import { client, rpc, wallet } from './rpc.ts';
import { calldataGas, paymentContextOf, willPayCalldata } from './sponsorship.ts';
import { signSponsoredTx, type SponsoredTxFields } from './tx53.ts';

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface VaultState {
  readonly payer: Address;
  readonly lockedWei: bigint;
  readonly maxGasPriceWei: bigint;
  readonly pendingWithdrawalWei: bigint;
  readonly waterLevelWei: bigint;
  readonly shortfallWei: bigint;
}

export interface SponsoredRequest {
  readonly sender: SignerKey;
  readonly payer: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value?: bigint;
  readonly payerData?: Hex;
  readonly gasLimit?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
}

export interface Preflight {
  readonly fields: SponsoredTxFields;
  readonly checks: readonly Check[];
  readonly ok: boolean;
  readonly willPay: { readonly accepted: boolean; readonly detail: string };
  readonly body: { readonly ok: boolean; readonly detail: string };
  readonly vault: VaultState;
}

export interface SendResult {
  readonly hash: Hex;
  readonly broadcast: 'accepted' | 'rejected';
  readonly rpcError?: string;
  readonly receipt?: TransactionReceipt;
}

const DEFAULT_MAX_FEE = 1_000_000_000n; // 1 gwei = Atlantic base fee
const GAS_MARGIN_BPS = 12_500n; // +25 %
const RECEIPT_TIMEOUT_MS = 60_000;

export const phrs = (wei: bigint): string => `${formatEther(wei)} PHRS`;
export const gwei = (wei: bigint): string => `${formatGwei(wei)} gwei`;

/** Water level W = M × G × P from the payer's vault settings. */
export async function vaultState(payer: Address): Promise<VaultState> {
  const c = client();
  const [lockedWei, maxGasPriceWei, withdrawal] = await Promise.all([
    c.readContract({ address: SPONSOR_REGISTRY, abi: registryAbi, functionName: 'lockedBalanceOf', args: [payer] }),
    c.readContract({ address: SPONSOR_REGISTRY, abi: registryAbi, functionName: 'maxGasPriceOf', args: [payer] }),
    c.readContract({ address: SPONSOR_REGISTRY, abi: registryAbi, functionName: 'withdrawalOf', args: [payer] }),
  ]);
  const waterLevelWei = MAX_TXS_PER_BLOCK * MAX_GAS_PER_TX * maxGasPriceWei;
  return {
    payer,
    lockedWei,
    maxGasPriceWei,
    pendingWithdrawalWei: withdrawal[0],
    waterLevelWei,
    shortfallWei: waterLevelWei > lockedWei ? waterLevelWei - lockedWei : 0n,
  };
}

/** Explains a revert from eth_call: QuotaGuardSponsor's Denied(reason), a reason string, or raw data. */
export function explainRevert(err: unknown): string {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      if (reverted.data?.errorName === 'Denied') return `Denied(${reasonName(Number(reverted.data.args?.[0]))})`;
      if (reverted.reason) return reverted.reason;
      if (reverted.data?.errorName) return reverted.data.errorName;
    }
    const raw = (err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data;
    if (raw) {
      try {
        const decoded = decodeErrorResult({ abi: quotaGuardAbi, data: raw });
        if (decoded.errorName === 'Denied') return `Denied(${reasonName(Number(decoded.args[0]))})`;
      } catch {
        return `reverted with data ${raw}`;
      }
    }
    return redact(err.shortMessage);
  }
  return errorText(err);
}

const SIMULATION_GAS = 2_000_000n;
const SIMULATION_BALANCE = 10n ** 18n;

/**
 * eth_call willPay from the sender, with the context the node would build.
 * Atlantic runs eth_call with a zero base fee unless a legacy gasPrice is given, which makes
 * base-fee-dependent policies (such as the FaucetSponsor's allowance) accept in simulation and
 * reject on chain. So the call carries gasPrice = maxFeePerGas, plus a state override that gives the
 * sender a balance for the simulated gas (sponsored senders often hold nothing).
 */
export async function simulateWillPay(
  payer: Address,
  fields: SponsoredTxFields,
  sender: Address,
): Promise<{ accepted: boolean; detail: string }> {
  const call = {
    from: sender,
    to: payer,
    data: willPayCalldata(paymentContextOf(fields, sender)),
    gas: numberToHex(SIMULATION_GAS),
    gasPrice: numberToHex(fields.maxFeePerGas > 0n ? fields.maxFeePerGas : 1n),
  };
  try {
    const data = await rpc<Hex>('eth_call', [
      call,
      'latest',
      { [sender]: { balance: numberToHex(SIMULATION_BALANCE) } },
    ]);
    const willing = decodeFunctionResult({ abi: sponsorAbi, functionName: 'willPay', data });
    return { accepted: willing === true, detail: willing ? 'returned true' : 'returned false' };
  } catch (err) {
    return { accepted: false, detail: explainRevert(err) };
  }
}

async function estimateGasLimit(req: SponsoredRequest, base: Omit<SponsoredTxFields, 'gasLimit'>): Promise<bigint> {
  const c = client();
  const sender = req.sender.address;
  const body = await c.estimateGas({ account: sender, to: req.to, data: req.data, value: req.value ?? 0n });
  const ctxData = willPayCalldata(paymentContextOf({ ...base, gasLimit: MAX_GAS_PER_TX }, sender));
  // Authorization gas: a direct willPay call costs 21,000 + calldata + execution; keep the execution part.
  // If willPay rejects, size generously so the preflight still reports the real rejection reason.
  const authorization = await c
    .estimateGas({ account: sender, to: req.payer, data: ctxData })
    .then((direct) => direct - 21_000n - calldataGas(ctxData))
    .catch(() => 100_000n);
  const payerDataGas = calldataGas(base.payerData);
  return ((body + (authorization > 0n ? authorization : 0n) + payerDataGas) * GAS_MARGIN_BPS) / 10_000n;
}

/** Everything that can be checked before signing: activation, vault funding, willPay, the body, gas. */
export async function preflight(req: SponsoredRequest): Promise<Preflight> {
  const c = client();
  const sender = req.sender.address;
  const [nonce, balance, payerCode, vault] = await Promise.all([
    c.getTransactionCount({ address: sender, blockTag: 'pending' }),
    c.getBalance({ address: sender }),
    c.getCode({ address: req.payer }),
    vaultState(req.payer),
  ]);
  const maxFeePerGas = req.maxFeePerGas ?? DEFAULT_MAX_FEE;
  const base = {
    chainId: BigInt(ATLANTIC_CHAIN_ID),
    nonce: BigInt(nonce),
    maxPriorityFeePerGas: req.maxPriorityFeePerGas ?? 0n,
    maxFeePerGas,
    to: req.to,
    value: req.value ?? 0n,
    data: req.data,
    accessList: [],
    payer: req.payer,
    payerData: req.payerData ?? '0x',
  } satisfies Omit<SponsoredTxFields, 'gasLimit'>;
  const gasLimit = req.gasLimit ?? (await estimateGasLimit(req, base));
  const fields: SponsoredTxFields = { ...base, gasLimit };

  const [willPay, body] = await Promise.all([
    simulateWillPay(req.payer, fields, sender),
    c
      .call({ account: sender, to: req.to, data: req.data, value: fields.value })
      .then(() => ({ ok: true, detail: 'body succeeds in simulation' }))
      .catch((err: unknown) => ({ ok: false, detail: `body reverts: ${explainRevert(err)}` })),
  ]);

  const checks: Check[] = [
    {
      name: 'payer is a contract',
      ok: Boolean(payerCode && payerCode !== '0x'),
      detail: payerCode && payerCode !== '0x' ? 'contract payer: willPay authorizes' : 'no code at payer',
    },
    {
      name: 'vault at or above water level',
      ok: vault.shortfallWei === 0n && vault.maxGasPriceWei > 0n,
      detail: `locked ${phrs(vault.lockedWei)}, water level M×G×P = ${MAX_TXS_PER_BLOCK}×${MAX_GAS_PER_TX}×${gwei(vault.maxGasPriceWei)} = ${phrs(vault.waterLevelWei)}${vault.shortfallWei > 0n ? `, short by ${phrs(vault.shortfallWei)}` : ''}`,
    },
    {
      name: 'no pending vault withdrawal',
      ok: vault.pendingWithdrawalWei === 0n,
      detail: `pending ${phrs(vault.pendingWithdrawalWei)}`,
    },
    {
      name: 'max fee within vault max gas price',
      ok: maxFeePerGas <= vault.maxGasPriceWei,
      detail: `maxFeePerGas ${gwei(maxFeePerGas)} vs vault max ${gwei(vault.maxGasPriceWei)}`,
    },
    {
      name: 'sender covers value',
      ok: balance >= fields.value,
      detail: `sender balance ${phrs(balance)}, value ${phrs(fields.value)}`,
    },
    { name: 'willPay accepts', ok: willPay.accepted, detail: willPay.detail },
    { name: 'body succeeds', ok: body.ok, detail: body.detail },
    {
      name: 'gas limit within chain cap',
      ok: gasLimit <= MAX_GAS_PER_TX,
      detail: `gasLimit ${gasLimit}, payer exposure gasLimit×maxFee = ${phrs(gasLimit * maxFeePerGas)}`,
    },
  ];
  return {
    fields,
    checks,
    ok: checks.every((ch) => ch.ok || ch.name === 'body succeeds'),
    willPay,
    body,
    vault,
  };
}

/** Polls for a receipt without tight loops; resolves undefined if none arrives in time. */
export async function waitForReceipt(
  hash: Hex,
  timeoutMs = RECEIPT_TIMEOUT_MS,
): Promise<TransactionReceipt | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await client()
      .getTransactionReceipt({ hash })
      .catch(() => undefined);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return undefined;
}

/** Signs and broadcasts a 0x53 transaction. A node rejection is a result, not an exception. */
export async function sendSponsored(fields: SponsoredTxFields, sender: SignerKey): Promise<SendResult> {
  const signed = await signSponsoredTx(fields, sender.privateKey);
  if (signed.sender !== sender.address) throw new Error('signature does not recover to the sender');
  try {
    const hash = await rpc<Hex>('eth_sendRawTransaction', [signed.raw]);
    if (hash.toLowerCase() !== signed.hash.toLowerCase()) throw new Error(`node returned hash ${hash}`);
    const receipt = await waitForReceipt(signed.hash);
    return { hash: signed.hash, broadcast: 'accepted', receipt };
  } catch (err) {
    const rpcError = redact(err instanceof BaseError ? (err.details ?? err.shortMessage) : String(err));
    return { hash: signed.hash, broadcast: 'rejected', rpcError };
  }
}

/** Broadcasts an ordinary EIP-1559 transaction paid by the sender and returns its hash at once. */
export async function broadcastNormal(
  key: SignerKey,
  tx: { to: Address; data?: Hex; value?: bigint; gas?: bigint; maxFeePerGas?: bigint },
): Promise<Hex> {
  const w = wallet(key);
  const c = client();
  const gas =
    tx.gas ?? ((await c.estimateGas({ account: key.address, to: tx.to, data: tx.data, value: tx.value })) * 12n) / 10n;
  return w.sendTransaction({
    chain: w.chain,
    account: w.account,
    to: tx.to,
    data: tx.data,
    value: tx.value,
    gas,
    maxFeePerGas: tx.maxFeePerGas ?? 2n * DEFAULT_MAX_FEE,
    maxPriorityFeePerGas: 0n,
  });
}

/** Sends an ordinary EIP-1559 transaction paid by the sender and waits for its receipt. */
export async function sendNormal(
  key: SignerKey,
  tx: { to: Address; data?: Hex; value?: bigint; gas?: bigint; maxFeePerGas?: bigint },
): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const hash = await broadcastNormal(key, tx);
  const receipt = await waitForReceipt(hash);
  if (!receipt) throw new Error(`no receipt for ${hash} within ${RECEIPT_TIMEOUT_MS / 1000}s`);
  return { hash, receipt };
}

/** Deploys creation bytecode (with encoded constructor args appended) from the given key. */
export async function deploy(key: SignerKey, bytecode: Hex): Promise<{ hash: Hex; address: Address }> {
  const w = wallet(key);
  const gas = (await client().estimateGas({ account: key.address, data: bytecode })) + 100_000n;
  const hash = await w.sendTransaction({
    chain: w.chain,
    account: w.account,
    data: bytecode,
    gas,
    maxFeePerGas: 2n * DEFAULT_MAX_FEE,
    maxPriorityFeePerGas: 0n,
  });
  const receipt = await waitForReceipt(hash);
  if (!receipt?.contractAddress || receipt.status !== 'success') throw new Error(`deployment ${hash} failed`);
  return { hash, address: getAddress(receipt.contractAddress) };
}
