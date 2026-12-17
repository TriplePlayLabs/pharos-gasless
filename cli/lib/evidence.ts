// Snapshots and direct (self-paid) willPay calls used by the warmup and verify commands.
import { decodeEventLog, numberToHex, type Address, type Hex, type TransactionReceipt } from 'viem';

import { accountState } from './accounts.ts';
import { faucetSponsorAbi, quotaGuardAbi } from './abi.ts';
import { FAUCET_SPONSOR, roleAddress, type Role, type SignerKey } from './config.ts';
import { client, rpc } from './rpc.ts';
import { explainRevert, sendNormal, vaultState } from './send.ts';
import { willPayCalldata, type PaymentContext } from './sponsorship.ts';

export interface QuotaSnapshot {
  readonly txLimit: number;
  readonly txUsed: number;
  readonly budgetWei: string;
  readonly spentWei: string;
  readonly lastSponsoredAt: number;
}

export interface AccountSnapshot {
  readonly role: Role;
  readonly address: Address;
  readonly exists: boolean;
  readonly nonce: string;
  readonly balanceWei: string;
  readonly quota?: QuotaSnapshot;
  readonly faucetAllowanceWei?: string;
}

export async function quotaOf(sponsor: Address, who: Address): Promise<QuotaSnapshot> {
  const a = await client().readContract({
    address: sponsor,
    abi: quotaGuardAbi,
    functionName: 'accountOf',
    args: [who],
  });
  return {
    txLimit: a.txLimit,
    txUsed: a.txUsed,
    budgetWei: a.budgetWei.toString(),
    spentWei: a.spentWei.toString(),
    lastSponsoredAt: a.lastSponsoredAt,
  };
}

export async function faucetAllowance(who: Address): Promise<bigint> {
  return client().readContract({
    address: FAUCET_SPONSOR,
    abi: faucetSponsorAbi,
    functionName: 'allowanceOf',
    args: [who],
  });
}

export async function snapshot(
  roles: readonly Role[],
  opts: { sponsor?: Address; faucet?: boolean },
): Promise<{ block: string; accounts: AccountSnapshot[]; vault?: Record<string, string> }> {
  const block = await client().getBlockNumber();
  const accounts: AccountSnapshot[] = [];
  for (const role of roles) {
    const address = roleAddress(role);
    const s = await accountState(address);
    accounts.push({
      role,
      address,
      exists: s.exists,
      nonce: s.nonce.toString(),
      balanceWei: s.balanceWei.toString(),
      quota: opts.sponsor ? await quotaOf(opts.sponsor, address) : undefined,
      faucetAllowanceWei: opts.faucet ? (await faucetAllowance(address)).toString() : undefined,
    });
  }
  let vault: Record<string, string> | undefined;
  const payer = opts.sponsor ?? (opts.faucet ? FAUCET_SPONSOR : undefined);
  if (payer) {
    const v = await vaultState(payer);
    vault = {
      payer,
      lockedWei: v.lockedWei.toString(),
      maxGasPriceWei: v.maxGasPriceWei.toString(),
      waterLevelWei: v.waterLevelWei.toString(),
      shortfallWei: v.shortfallWei.toString(),
      pendingWithdrawalWei: v.pendingWithdrawalWei.toString(),
    };
  }
  return { block: block.toString(), accounts, vault };
}

export interface DirectCall {
  readonly hash: Hex;
  readonly block: string;
  readonly status: 'success' | 'reverted';
  readonly gasUsed: string;
  readonly feePaidBySenderWei: string;
  readonly observedReason: string;
  readonly sponsoredEvent?: Record<string, string>;
}

const DIRECT_CALL_GAS = 300_000n;

/**
 * Calls willPay in an ordinary transaction paid by `caller`. The receipt shows accept (success, with a
 * Sponsored event) or reject (reverted); the reason is read by replaying the call at the parent block.
 */
export async function directWillPay(
  caller: SignerKey,
  sponsor: Address,
  ctx: PaymentContext,
  opts?: { readonly maxFeePerGas?: bigint; readonly explain?: (err: unknown) => string },
): Promise<DirectCall> {
  const data = willPayCalldata(ctx);
  const { hash, receipt } = await sendNormal(caller, {
    to: sponsor,
    data,
    gas: DIRECT_CALL_GAS,
    maxFeePerGas: opts?.maxFeePerGas,
  });
  const observedReason =
    receipt.status === 'success'
      ? 'None (accepted)'
      : await replayReason(caller.address, sponsor, data, receipt, { explain: opts?.explain });
  return {
    hash,
    block: receipt.blockNumber.toString(),
    status: receipt.status,
    gasUsed: receipt.gasUsed.toString(),
    feePaidBySenderWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    observedReason,
    sponsoredEvent: sponsoredEventOf(receipt),
  };
}

export async function replayReason(
  from: Address,
  to: Address,
  data: Hex,
  receipt: TransactionReceipt,
  opts?: { readonly gas?: bigint; readonly explain?: (err: unknown) => string },
): Promise<string> {
  const gas = opts?.gas ?? DIRECT_CALL_GAS;
  const explain = opts?.explain ?? explainRevert;
  try {
    await rpc('eth_call', [
      { from, to, data, gas: numberToHex(gas), gasPrice: numberToHex(receipt.effectiveGasPrice) },
      numberToHex(receipt.blockNumber - 1n),
    ]);
    return 'replay did not revert (state changed within the block)';
  } catch (err) {
    return explain(err);
  }
}

export function sponsoredEventOf(receipt: TransactionReceipt): Record<string, string> | undefined {
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: quotaGuardAbi, data: log.data, topics: log.topics });
      if (ev.eventName === 'Sponsored') {
        return Object.fromEntries(Object.entries(ev.args).map(([k, v]) => [k, String(v)]));
      }
    } catch {
      // not a QuotaGuardSponsor event
    }
  }
  return undefined;
}
