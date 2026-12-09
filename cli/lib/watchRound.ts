// One round of `pnpm gasless watch`: read, assess, maybe top up, print, maybe alert. Every effect goes
// through `WatchDeps`, so the tests drive it with mocked reads and a mocked owner.
import type { Address, Hex } from 'viem';

import {
  alertPayload,
  assess,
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
  readonly fundVault: (amountWei: bigint) => Promise<Hex>;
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
    deps.log(`  alert failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runRound(deps: WatchDeps, opts: WatchOptions, state: WatchState): Promise<RoundResult> {
  let reading = await deps.read();
  let assessment = assess(reading, opts.warnBelowWei);
  let toppedUpWei = state.toppedUpWei;
  let topUp: AlertPayload['topUp'];

  const plan = planTopUp(assessment, reading, opts.topUp, toppedUpWei);
  if (plan.action === 'skip') deps.log(`  top-up skipped: ${plan.reason}`);
  if (plan.action === 'fund' && plan.dryRun) {
    deps.log(`  dry run: would ${plan.reason}`);
    topUp = { amountWei: plan.amountWei.toString(), dryRun: true };
  }
  if (plan.action === 'fund' && !plan.dryRun) {
    const hash = await deps.fundVault(plan.amountWei);
    toppedUpWei += plan.amountWei;
    deps.log(`  topped up: ${plan.reason}, tx ${hash}`);
    topUp = { amountWei: plan.amountWei.toString(), dryRun: false, hash };
    try {
      reading = await deps.read();
      assessment = assess(reading, opts.warnBelowWei);
    } catch (err) {
      // The top-up is counted either way, so --max-total holds even when the re-read fails.
      deps.log(`  could not re-read after the top-up: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const at = deps.now();
  deps.log(statusLine(at, reading, assessment));
  if (opts.alerts && (shouldAlert(state.previousLevel, assessment.level) || (topUp && !topUp.dryRun))) {
    await sendAlert(deps, alertPayload(opts.sponsor, at, reading, assessment, topUp));
  }
  return { state: { previousLevel: assessment.level, toppedUpWei }, reading, assessment };
}
