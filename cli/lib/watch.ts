// Vault watch logic with no I/O: water level, headroom, alert level, top-up plan, status line and
// input validation. `cli/commands/watch.ts` wires it to the chain; `watch.test.ts` drives it with mocks.
import { formatEther, formatGwei, parseEther, type Address } from 'viem';

import { MAX_GAS_PER_TX, MAX_TXS_PER_BLOCK } from './config.ts';

/** Share of the water level used as the default warning threshold: 10 %. */
export const DEFAULT_WARN_FRACTION_BPS = 1_000n;
const BPS = 10_000n;
/** The owner keeps this much PHRS for the fundVault transaction's own gas. */
export const OWNER_GAS_RESERVE_WEI = parseEther('0.001');

export interface QuotaReading {
  readonly label: string;
  readonly address: Address;
  readonly txLimit: number;
  readonly txUsed: number;
  readonly budgetWei: bigint;
  readonly spentWei: bigint;
}

/** One round of reads, all taken in the same block through Multicall3. */
export interface VaultReading {
  readonly block: bigint;
  readonly lockedWei: bigint;
  readonly maxGasPriceWei: bigint;
  readonly pendingWithdrawalWei: bigint;
  readonly ownerBalanceWei: bigint;
  readonly totalAllocatedWei: bigint;
  readonly poolCapWei: bigint;
  readonly quotas: readonly QuotaReading[];
}

/** ok: headroom at or above the threshold. warn: below it. critical: the node refuses the vault. */
export type Level = 'ok' | 'warn' | 'critical';

export interface Assessment {
  readonly waterLevelWei: bigint;
  /** lockedWei − waterLevelWei; negative below the water level. */
  readonly headroomWei: bigint;
  readonly thresholdWei: bigint;
  readonly level: Level;
  readonly reason: string;
}

export interface TopUpConfig {
  readonly amountWei: bigint;
  /** Per run. */
  readonly maxTotalWei: bigint;
  /** Per UTC day, across runs (persisted in the top-up ledger). */
  readonly maxDailyWei: bigint;
  readonly dryRun: boolean;
}

/** No flag can raise the daily top-up cap above this. */
export const DAILY_TOP_UP_CEILING_WEI = parseEther('25');

export type TopUpPlan =
  | { readonly action: 'none'; readonly reason: string }
  | { readonly action: 'skip'; readonly reason: string }
  | { readonly action: 'fund'; readonly amountWei: bigint; readonly dryRun: boolean; readonly reason: string };

/** W = M × G × P: the vault must hold at least this or the node answers errcode 164. */
export function waterLevel(maxGasPriceWei: bigint): bigint {
  return MAX_TXS_PER_BLOCK * MAX_GAS_PER_TX * maxGasPriceWei;
}

export function defaultThreshold(waterLevelWei: bigint): bigint {
  return (waterLevelWei * DEFAULT_WARN_FRACTION_BPS) / BPS;
}

export function assess(reading: VaultReading, warnBelowWei?: bigint): Assessment {
  const waterLevelWei = waterLevel(reading.maxGasPriceWei);
  const headroomWei = reading.lockedWei - waterLevelWei;
  const thresholdWei = warnBelowWei ?? defaultThreshold(waterLevelWei);
  const base = { waterLevelWei, headroomWei, thresholdWei };
  if (reading.maxGasPriceWei === 0n) {
    return { ...base, level: 'critical', reason: 'the vault has no max gas price, so no transaction can use it' };
  }
  if (reading.pendingWithdrawalWei > 0n) {
    return { ...base, level: 'critical', reason: 'a vault withdrawal is pending' };
  }
  if (headroomWei < 0n) {
    return { ...base, level: 'critical', reason: 'below the water level: the node refuses with errcode 164' };
  }
  if (headroomWei < thresholdWei) {
    return { ...base, level: 'warn', reason: 'headroom above the water level is below the threshold' };
  }
  return { ...base, level: 'ok', reason: 'headroom at or above the threshold' };
}

/**
 * Decides whether the owner tops up this round. Never more than `maxTotalWei` in one run, never while a
 * withdrawal is pending (the registry would keep it locked for the withdrawal), and never more than the
 * owner can pay while keeping gas for the transaction itself.
 */
export function planTopUp(
  a: Assessment,
  reading: VaultReading,
  cfg: TopUpConfig | undefined,
  toppedUpWei: bigint,
  toppedUpTodayWei: bigint,
): TopUpPlan {
  if (!cfg) return { action: 'none', reason: 'top-up is off' };
  if (a.level === 'ok') return { action: 'none', reason: 'headroom is above the threshold' };
  if (reading.pendingWithdrawalWei > 0n) return { action: 'skip', reason: 'a vault withdrawal is pending' };
  if (reading.maxGasPriceWei === 0n) return { action: 'skip', reason: 'the vault has no max gas price' };
  const dailyCap = cfg.maxDailyWei < DAILY_TOP_UP_CEILING_WEI ? cfg.maxDailyWei : DAILY_TOP_UP_CEILING_WEI;
  const leftRun = cfg.maxTotalWei - toppedUpWei;
  const leftToday = dailyCap - toppedUpTodayWei;
  if (leftRun <= 0n) return { action: 'skip', reason: `--max-total ${phrs(cfg.maxTotalWei)} reached in this run` };
  if (leftToday <= 0n) return { action: 'skip', reason: `daily cap ${phrs(dailyCap)} reached today (UTC)` };
  const left = leftRun < leftToday ? leftRun : leftToday;
  const amountWei = cfg.amountWei < left ? cfg.amountWei : left;
  if (reading.ownerBalanceWei < amountWei + OWNER_GAS_RESERVE_WEI) {
    return {
      action: 'skip',
      reason: `the owner holds ${phrs(reading.ownerBalanceWei)}, less than ${phrs(amountWei)} plus gas`,
    };
  }
  const capped = amountWei < cfg.amountWei ? ` (capped, ${phrs(left)} left in this run and today)` : '';
  return { action: 'fund', amountWei, dryRun: cfg.dryRun, reason: `fundVault ${phrs(amountWei)}${capped}` };
}

export const phrs = (wei: bigint): string => `${formatEther(wei)} PHRS`;

function quotaText(q: QuotaReading): string {
  return `${q.label} ${q.txUsed}/${q.txLimit} tx ${formatEther(q.spentWei)}/${formatEther(q.budgetWei)}`;
}

export function statusLine(at: Date, r: VaultReading, a: Assessment): string {
  const comparison = a.headroomWei < a.thresholdWei ? '<' : '>=';
  return [
    `${at.toISOString()} block ${r.block}`,
    `vault ${phrs(r.lockedWei)}`,
    `W ${phrs(a.waterLevelWei)} (P ${formatGwei(r.maxGasPriceWei)} gwei)`,
    `headroom ${phrs(a.headroomWei)} ${comparison} ${phrs(a.thresholdWei)}`,
    `withdrawal ${phrs(r.pendingWithdrawalWei)}`,
    `pool ${formatEther(r.totalAllocatedWei)}/${formatEther(r.poolCapWei)}`,
    `quota ${r.quotas.length === 0 ? 'none' : r.quotas.map(quotaText).join(', ')}`,
    a.level.toUpperCase(),
  ].join(' | ');
}

/** Alert on every change of level, and on the first round when it is not ok. */
export function shouldAlert(previous: Level | undefined, current: Level): boolean {
  return previous === undefined ? current !== 'ok' : previous !== current;
}

export interface AlertPayload {
  readonly source: 'pharos-gasless watch';
  readonly level: Level;
  readonly reason: string;
  readonly sponsor: Address;
  readonly block: string;
  readonly lockedWei: string;
  readonly waterLevelWei: string;
  readonly headroomWei: string;
  readonly thresholdWei: string;
  readonly pendingWithdrawalWei: string;
  readonly topUp?: { readonly amountWei: string; readonly dryRun: boolean; readonly hash?: string };
  readonly at: string;
}

export function alertPayload(
  sponsor: Address,
  at: Date,
  r: VaultReading,
  a: Assessment,
  topUp?: AlertPayload['topUp'],
): AlertPayload {
  return {
    source: 'pharos-gasless watch',
    level: a.level,
    reason: a.reason,
    sponsor,
    block: r.block.toString(),
    lockedWei: r.lockedWei.toString(),
    waterLevelWei: a.waterLevelWei.toString(),
    headroomWei: a.headroomWei.toString(),
    thresholdWei: a.thresholdWei.toString(),
    pendingWithdrawalWei: r.pendingWithdrawalWei.toString(),
    ...(topUp ? { topUp } : {}),
    at: at.toISOString(),
  };
}

/** Parses a positive PHRS amount such as `0.5`; rejects anything that is not a plain decimal. */
export function parsePhrs(name: string, raw: string | undefined): bigint {
  if (raw === undefined || !/^\d+(\.\d{1,18})?$/.test(raw)) {
    throw new Error(`${name} must be a PHRS amount such as 0.5`);
  }
  const wei = parseEther(raw);
  if (wei <= 0n) throw new Error(`${name} must be above 0`);
  return wei;
}

/** Accepts only https URLs without embedded credentials. */
export function parseWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('the webhook URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('the webhook URL must use https');
  if (url.username || url.password) throw new Error('the webhook URL must not contain credentials');
  return url;
}

export const MIN_INTERVAL_SECONDS = 10;
export const DEFAULT_INTERVAL_SECONDS = 60;

export function parseInterval(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_INTERVAL_SECONDS;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS) {
    throw new Error(`--interval must be a whole number of seconds, at least ${MIN_INTERVAL_SECONDS}`);
  }
  return seconds;
}
