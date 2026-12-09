// Caps for a public demo: activations per address, per minute and per hour; vouchers per address and per
// hour; a daily budget of sponsored fees; and a lock so only one on-chain write runs at a time (the
// funder's and manager's nonces must not collide). State is in memory: run one server instance.
import type { Address } from 'viem';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type LimitVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };
const allowed: LimitVerdict = { ok: true };

/** A sliding-window counter: at most `limit` events per `windowMs`. */
export function createWindow(limit: number, windowMs: number, now: () => number) {
  let events: readonly number[] = [];
  const prune = (t: number): readonly number[] => events.filter((at) => t - at < windowMs);
  return {
    full(): boolean {
      events = prune(now());
      return events.length >= limit;
    },
    record(): void {
      events = [...prune(now()), now()];
    },
  };
}

export interface LimitSettings {
  readonly activationsPerMinute: number;
  readonly activationsPerHour: number;
  readonly activationsPerClientPerHour: number;
  readonly vouchersPerAddressPerHour: number;
  readonly vouchersPerHour: number;
  readonly dailyBudgetWei: bigint;
}

export interface Limits {
  /** Checks and records an activation for a wallet and a client (IP); `releaseActivation` frees the wallet. */
  readonly takeActivation: (address: Address, client: string) => LimitVerdict;
  readonly releaseActivation: (address: Address) => void;
  /** Checks and records a voucher, and reserves its worst-case fee against today's budget. */
  readonly takeVoucher: (address: Address, reservedWei: bigint) => LimitVerdict;
  /** Gives back a voucher's reservation that was never used (refused, or expired unsent) today. */
  readonly releaseVoucher: (reservedWei: bigint, reservedAt: number) => void;
  readonly budgetLeftWei: () => bigint;
}

export function createLimits(s: LimitSettings, now: () => number): Limits {
  const activated = new Set<string>();
  const perMinute = createWindow(s.activationsPerMinute, MINUTE_MS, now);
  const perHour = createWindow(s.activationsPerHour, HOUR_MS, now);
  const perClient = new Map<string, ReturnType<typeof createWindow>>();
  const vouchersAll = createWindow(s.vouchersPerHour, HOUR_MS, now);
  const vouchersBy = new Map<string, ReturnType<typeof createWindow>>();
  let day = Math.floor(now() / DAY_MS);
  let spentTodayWei = 0n;

  const rollDay = (): void => {
    const today = Math.floor(now() / DAY_MS);
    if (today !== day) {
      day = today;
      spentTodayWei = 0n;
    }
  };

  return {
    takeActivation(address, client) {
      const key = address.toLowerCase();
      if (activated.has(key))
        return { ok: false, reason: 'This wallet was already activated. Start over with a new one.' };
      if (perMinute.full()) return { ok: false, reason: 'Too many new wallets this minute. Try again in a minute.' };
      if (perHour.full()) return { ok: false, reason: 'The demo has reached its limit of new wallets for this hour.' };
      // Created only after the global caps pass, so the map grows by at most activationsPerHour per hour.
      const mine = perClient.get(client) ?? createWindow(s.activationsPerClientPerHour, HOUR_MS, now);
      if (mine.full()) return { ok: false, reason: 'You have made several new wallets this hour. Try again later.' };
      perClient.set(client, mine);
      mine.record();
      perMinute.record();
      perHour.record();
      activated.add(key);
      return allowed;
    },
    releaseActivation(address) {
      activated.delete(address.toLowerCase());
    },
    takeVoucher(address, reservedWei) {
      const key = address.toLowerCase();
      const mine = vouchersBy.get(key) ?? createWindow(s.vouchersPerAddressPerHour, HOUR_MS, now);
      vouchersBy.set(key, mine);
      rollDay();
      if (mine.full()) return { ok: false, reason: 'This wallet has asked for too many vouchers this hour.' };
      if (vouchersAll.full()) return { ok: false, reason: 'The demo has reached its limit of vouchers for this hour.' };
      if (spentTodayWei + reservedWei > s.dailyBudgetWei) {
        return { ok: false, reason: 'The demo has used up its gas budget for today. Try again tomorrow (UTC).' };
      }
      mine.record();
      vouchersAll.record();
      spentTodayWei += reservedWei;
      return allowed;
    },
    releaseVoucher(reservedWei, reservedAt) {
      rollDay();
      if (Math.floor(reservedAt / DAY_MS) !== day) return;
      spentTodayWei = spentTodayWei > reservedWei ? spentTodayWei - reservedWei : 0n;
    },
    budgetLeftWei() {
      rollDay();
      return s.dailyBudgetWei - spentTodayWei;
    },
  };
}

export interface RequestLimitSettings {
  readonly perClientPerMinute: number;
  readonly globalPerMinute: number;
  /** Most clients tracked at once; beyond it new clients are refused until windows empty. */
  readonly maxClients: number;
}

/** Limits API requests per client and in all, checked before any route runs (so before any RPC read). */
export function createRequestLimiter(s: RequestLimitSettings, now: () => number) {
  const all = createWindow(s.globalPerMinute, MINUTE_MS, now);
  const clients = new Map<string, ReturnType<typeof createWindow> & { last: number }>();
  const prune = (): void => {
    const t = now();
    for (const [k, w] of clients) if (t - w.last >= MINUTE_MS) clients.delete(k);
  };
  return function take(client: string): LimitVerdict {
    if (all.full()) return { ok: false, reason: 'The demo is busy. Please try again in a minute.' };
    let mine = clients.get(client);
    if (!mine) {
      if (clients.size >= s.maxClients) prune();
      if (clients.size >= s.maxClients) return { ok: false, reason: 'The demo is busy. Please try again in a minute.' };
      mine = { ...createWindow(s.perClientPerMinute, MINUTE_MS, now), last: now() };
      clients.set(client, mine);
    }
    if (mine.full()) return { ok: false, reason: 'Too many requests. Please wait a minute.' };
    mine.record();
    mine.last = now();
    all.record();
    return allowed;
  };
}

export class BusyError extends Error {}

/** Runs tasks one after another, in the order they were queued; refuses (BusyError) past `maxQueued`. */
export function createSerialLock(maxQueued = Number.POSITIVE_INFINITY): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  let queued = 0;
  return <T>(task: () => Promise<T>): Promise<T> => {
    if (queued >= maxQueued) return Promise.reject(new BusyError('queue full'));
    queued++;
    const run = tail.then(task, task).finally(() => {
      queued--;
    });
    tail = run.catch(() => undefined);
    return run;
  };
}
