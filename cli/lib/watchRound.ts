// One round of `pnpm gasless watch`: read, assess, maybe top up, print, maybe alert. Every effect goes
// through `WatchDeps`, so the tests drive it with mocked reads, a mocked owner and an in-memory ledger.
import type { Address, Hex } from 'viem';

import { errorText } from './config.ts';
import type { TopUpLedger } from './topupLedger.ts';
import {
  alertPayload,
  assess,
  phrs,
  planTopUp,
  shouldAlert,
  statusLine,
  type AlertPayload,
  type Assessment,
  type Level,
  type TopUpConfig,
  type VaultReading,
} from './watch.ts';

export interface WatchDeps {
  readonly read: () => Promise<VaultReading>;
  /** Broadcasts the owner's fundVault and returns its hash without waiting for the receipt. */
  readonly broadcastFundVault: (amountWei: bigint) => Promise<Hex>;
  readonly waitForReceipt: (hash: Hex) => Promise<'success' | 'reverted' | 'timeout'>;
  readonly ledger: TopUpLedger;
  readonly postAlert: (payload: AlertPayload) => Promise<void>;
  readonly log: (line: string) => void;
  readonly now: () => Date;
}

export interface WatchOptions {
  readonly sponsor: Address;
  readonly warnBelowWei?: bigint;
  readonly topUp?: TopUpConfig;
  readonly alerts: boolean;
}

export interface WatchState {
  readonly previousLevel?: Level;
  /** Sent in this run. Today's total across runs lives in the ledger. */
  readonly toppedUpWei: bigint;
}

export interface RoundResult {
  readonly state: WatchState;
  readonly reading: VaultReading;
  readonly assessment: Assessment;
}

export const INITIAL_STATE: WatchState = { toppedUpWei: 0n };

async function sendAlert(deps: WatchDeps, payload: AlertPayload): Promise<void> {
  try {
    await deps.postAlert(payload);
    deps.log(`  alert sent (${payload.level})`);
  } catch (err) {
    deps.log(`  alert failed: ${errorText(err)}`);
  }
}

/**
 * Sends one top-up. The amount is counted (in this run and in the ledger) as soon as the broadcast
 * returns a hash, and also when the broadcast fails without one, because the transaction may still have
 * reached the node. Only then does it wait for the receipt, so a timeout or crash cannot lift the cap.
 */
async function topUp(deps: WatchDeps, amountWei: bigint): Promise<Hex | undefined> {
  let hash: Hex | undefined;
  try {
    hash = await deps.broadcastFundVault(amountWei);
  } catch (err) {
    deps.log(`  top-up broadcast failed (counted against the caps anyway): ${errorText(err)}`);
  }
  deps.ledger.add(amountWei);
  if (!hash) return undefined;
  deps.log(`  top-up sent: fundVault ${phrs(amountWei)}, tx ${hash}`);
  const outcome = await deps.waitForReceipt(hash).catch(() => 'timeout' as const);
  if (outcome !== 'success') deps.log(`  top-up ${hash}: ${outcome}`);
  return hash;
}

export async function runRound(deps: WatchDeps, opts: WatchOptions, state: WatchState): Promise<RoundResult> {
  let reading = await deps.read();
  let assessment = assess(reading, opts.warnBelowWei);
  let toppedUpWei = state.toppedUpWei;
  let topUpInfo: AlertPayload['topUp'];

  const plan = planTopUp(assessment, reading, opts.topUp, toppedUpWei, opts.topUp ? deps.ledger.today() : 0n);
  if (plan.action === 'skip') deps.log(`  top-up skipped: ${plan.reason}`);
  if (plan.action === 'fund' && plan.dryRun) {
    deps.log(`  dry run: would ${plan.reason}`);
    topUpInfo = { amountWei: plan.amountWei.toString(), dryRun: true };
  }
  if (plan.action === 'fund' && !plan.dryRun) {
    const hash = await topUp(deps, plan.amountWei);
    toppedUpWei += plan.amountWei;
    topUpInfo = { amountWei: plan.amountWei.toString(), dryRun: false, ...(hash ? { hash } : {}) };
    try {
      reading = await deps.read();
      assessment = assess(reading, opts.warnBelowWei);
    } catch (err) {
      deps.log(`  could not re-read after the top-up: ${errorText(err)}`);
    }
  }

  const at = deps.now();
  deps.log(statusLine(at, reading, assessment));
  if (opts.alerts && (shouldAlert(state.previousLevel, assessment.level) || (topUpInfo && !topUpInfo.dryRun))) {
    await sendAlert(deps, alertPayload(opts.sponsor, at, reading, assessment, topUpInfo));
  }
  return { state: { previousLevel: assessment.level, toppedUpWei }, reading, assessment };
}
