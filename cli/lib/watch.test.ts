import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEther, parseGwei, type Hex } from 'viem';

import {
  assess,
  defaultThreshold,
  OWNER_GAS_RESERVE_WEI,
  parseInterval,
  parsePhrs,
  parseWebhookUrl,
  planTopUp,
  shouldAlert,
  statusLine,
  waterLevel,
  type AlertPayload,
  type VaultReading,
} from './watch.ts';
import { fileLedger, utcDay, type TopUpLedger } from './topupLedger.ts';
import { INITIAL_STATE, runRound, type WatchDeps, type WatchOptions } from './watchRound.ts';

const SPONSOR = '0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa';
const W = parseEther('20');

function reading(over: Partial<VaultReading> = {}): VaultReading {
  return {
    block: 100n,
    lockedWei: parseEther('25'),
    maxGasPriceWei: parseGwei('1'),
    pendingWithdrawalWei: 0n,
    ownerBalanceWei: parseEther('10'),
    totalAllocatedWei: parseEther('0.01'),
    poolCapWei: parseEther('0.02'),
    quotas: [
      {
        label: 'A',
        address: '0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01',
        txLimit: 20,
        txUsed: 4,
        budgetWei: parseEther('0.005'),
        spentWei: parseEther('0.00078849'),
      },
    ],
    ...over,
  };
}

const TOP_UP = {
  amountWei: parseEther('1'),
  maxTotalWei: parseEther('1.5'),
  maxDailyWei: parseEther('10'),
  dryRun: false,
} as const;

test('water level is 1,000 × 20,000,000 × P and the default threshold is 10 % of it', () => {
  assert.equal(waterLevel(parseGwei('1')), W);
  assert.equal(waterLevel(parseGwei('0.2')), parseEther('4'));
  assert.equal(defaultThreshold(W), parseEther('2'));
});

test('assess: ok at exactly the threshold, warn just below it', () => {
  assert.equal(assess(reading({ lockedWei: parseEther('22') })).level, 'ok');
  const below = assess(reading({ lockedWei: parseEther('22') - 1n }));
  assert.equal(below.level, 'warn');
  assert.equal(below.headroomWei, parseEther('2') - 1n);
});

test('assess: --warn-below replaces the default threshold', () => {
  const r = reading({ lockedWei: parseEther('20.05') });
  assert.equal(assess(r).level, 'warn');
  assert.equal(assess(r, parseEther('0.02')).level, 'ok');
  assert.equal(assess(r, parseEther('0.02')).thresholdWei, parseEther('0.02'));
});

test('assess: critical below the water level, with a pending withdrawal, or with no max gas price', () => {
  const below = assess(reading({ lockedWei: W - 1n }));
  assert.equal(below.level, 'critical');
  assert.equal(below.headroomWei, -1n);
  assert.equal(assess(reading({ pendingWithdrawalWei: 1n })).level, 'critical');
  assert.equal(assess(reading({ maxGasPriceWei: 0n })).level, 'critical');
});

test('planTopUp: nothing when off or when headroom is fine', () => {
  const low = reading({ lockedWei: parseEther('20.05') });
  assert.equal(planTopUp(assess(low), low, undefined, 0n, 0n).action, 'none');
  const fine = reading();
  assert.equal(planTopUp(assess(fine), fine, TOP_UP, 0n, 0n).action, 'none');
});

test('planTopUp: funds the configured amount, then caps at --max-total, then stops', () => {
  const low = reading({ lockedWei: parseEther('20.05') });
  const a = assess(low);
  const first = planTopUp(a, low, TOP_UP, 0n, 0n);
  assert.equal(first.action, 'fund');
  assert.equal(first.action === 'fund' && first.amountWei, parseEther('1'));
  const second = planTopUp(a, low, TOP_UP, parseEther('1'), 0n);
  assert.equal(second.action === 'fund' && second.amountWei, parseEther('0.5'));
  assert.equal(planTopUp(a, low, TOP_UP, parseEther('1.5'), 0n).action, 'skip');
});

test('planTopUp: skips when the owner cannot pay the amount plus gas, or a withdrawal is pending', () => {
  const poor = reading({ lockedWei: parseEther('20.05'), ownerBalanceWei: parseEther('1') });
  assert.equal(planTopUp(assess(poor), poor, TOP_UP, 0n, 0n).action, 'skip');
  const justEnough = reading({
    lockedWei: parseEther('20.05'),
    ownerBalanceWei: parseEther('1') + OWNER_GAS_RESERVE_WEI,
  });
  assert.equal(planTopUp(assess(justEnough), justEnough, TOP_UP, 0n, 0n).action, 'fund');
  const pending = reading({ lockedWei: parseEther('20.05'), pendingWithdrawalWei: 1n });
  assert.equal(planTopUp(assess(pending), pending, TOP_UP, 0n, 0n).action, 'skip');
});

test('planTopUp: carries the dry-run flag', () => {
  const low = reading({ lockedWei: parseEther('20.05') });
  const plan = planTopUp(assess(low), low, { ...TOP_UP, dryRun: true }, 0n, 0n);
  assert.equal(plan.action === 'fund' && plan.dryRun, true);
});

test('shouldAlert: first non-ok round and every change of level', () => {
  assert.equal(shouldAlert(undefined, 'ok'), false);
  assert.equal(shouldAlert(undefined, 'warn'), true);
  assert.equal(shouldAlert('warn', 'warn'), false);
  assert.equal(shouldAlert('warn', 'critical'), true);
  assert.equal(shouldAlert('critical', 'ok'), true);
});

test('statusLine shows the vault, water level, headroom, quotas and level', () => {
  const r = reading({ lockedWei: parseEther('20.05') });
  const line = statusLine(new Date('2026-12-09T10:00:00Z'), r, assess(r));
  assert.match(line, /^2026-12-09T10:00:00.000Z block 100 \| vault 20.05 PHRS \| W 20 PHRS \(P 1 gwei\)/);
  assert.match(line, /headroom 0.05 PHRS < 2 PHRS/);
  assert.match(line, /quota A 4\/20 tx 0.00078849\/0.005/);
  assert.match(line, /\| WARN$/);
});

test('parsePhrs accepts plain positive decimals only', () => {
  assert.equal(parsePhrs('--x', '0.5'), parseEther('0.5'));
  for (const bad of [undefined, '', '0', '-1', '1e3', 'abc', '0x10', '1.0000000000000000001']) {
    assert.throws(() => parsePhrs('--x', bad), /--x/);
  }
});

test('parseWebhookUrl accepts https only, without credentials', () => {
  assert.equal(parseWebhookUrl('https://hooks.example.com/a?b=1').hostname, 'hooks.example.com');
  assert.throws(() => parseWebhookUrl('http://hooks.example.com'), /https/);
  assert.throws(() => parseWebhookUrl('https://user:pw@hooks.example.com'), /credentials/);
  assert.throws(() => parseWebhookUrl('not a url'), /valid URL/);
});

test('parseInterval defaults to 60 s and refuses less than 10 s', () => {
  assert.equal(parseInterval(undefined), 60);
  assert.equal(parseInterval('30'), 30);
  assert.throws(() => parseInterval('5'));
  assert.throws(() => parseInterval('1.5'));
});

interface Mock {
  readonly deps: WatchDeps;
  readonly lines: string[];
  readonly alerts: AlertPayload[];
  readonly funded: bigint[];
}

interface MockOptions {
  failAlert?: boolean;
  failReadAfter?: number;
  failBroadcast?: boolean;
  receipt?: 'success' | 'reverted' | 'timeout';
  ledger?: TopUpLedger;
}

function memoryLedger(start = 0n): TopUpLedger & { total: () => bigint } {
  let total = start;
  return { today: () => total, add: (wei) => void (total += wei), total: () => total };
}

function mock(readings: VaultReading[], opts: MockOptions = {}): Mock {
  const lines: string[] = [];
  const alerts: AlertPayload[] = [];
  const funded: bigint[] = [];
  let reads = 0;
  const deps: WatchDeps = {
    read: async () => {
      reads++;
      if (opts.failReadAfter !== undefined && reads > opts.failReadAfter) throw new Error('rpc down');
      const r = readings[Math.min(reads - 1, readings.length - 1)];
      if (!r) throw new Error('no reading');
      return r;
    },
    broadcastFundVault: async (amountWei) => {
      funded.push(amountWei);
      if (opts.failBroadcast) throw new Error('socket hang up');
      return '0xabc' as Hex;
    },
    waitForReceipt: async () => opts.receipt ?? 'success',
    ledger: opts.ledger ?? memoryLedger(),
    postAlert: async (payload) => {
      if (opts.failAlert) throw new Error('webhook answered HTTP 500');
      alerts.push(payload);
    },
    log: (line) => lines.push(line),
    now: () => new Date('2026-12-09T10:00:00Z'),
  };
  return { deps, lines, alerts, funded };
}

const OPTS: WatchOptions = { sponsor: SPONSOR, alerts: true };

test('runRound: dry run logs the top-up and sends nothing on chain', async () => {
  const m = mock([reading({ lockedWei: parseEther('20.05') })]);
  const res = await runRound(m.deps, { ...OPTS, topUp: { ...TOP_UP, dryRun: true } }, INITIAL_STATE);
  assert.deepEqual(m.funded, []);
  assert.equal(res.state.toppedUpWei, 0n);
  assert.ok(m.lines.some((l) => l.includes('dry run: would fundVault 1 PHRS')));
  assert.equal(m.alerts[0]?.topUp?.dryRun, true);
});

test('runRound: tops up, re-reads, and never exceeds --max-total across rounds', async () => {
  const low = reading({ lockedWei: parseEther('20.05') });
  const m = mock([low]);
  let state = INITIAL_STATE;
  for (let i = 0; i < 4; i++) state = (await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, state)).state;
  assert.deepEqual(m.funded, [parseEther('1'), parseEther('0.5')]);
  assert.equal(state.toppedUpWei, parseEther('1.5'));
  assert.ok(m.lines.some((l) => l.includes('--max-total 1.5 PHRS reached')));
});

test('runRound: a top-up that lifts the vault reports the new level', async () => {
  const m = mock([reading({ lockedWei: parseEther('20.05') }), reading({ lockedWei: parseEther('22.05') })]);
  const res = await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, INITIAL_STATE);
  assert.equal(res.assessment.level, 'ok');
  assert.equal(m.alerts.length, 1);
  assert.equal(m.alerts[0]?.topUp?.hash, '0xabc');
});

test('runRound: a failed re-read after a top-up still counts the top-up', async () => {
  const m = mock([reading({ lockedWei: parseEther('20.05') })], { failReadAfter: 1 });
  const res = await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, INITIAL_STATE);
  assert.equal(res.state.toppedUpWei, parseEther('1'));
  assert.ok(m.lines.some((l) => l.includes('could not re-read')));
});

test('runRound: alerts only on a change of level, and a failing webhook does not stop the watch', async () => {
  const m = mock([reading({ lockedWei: parseEther('20.05') })]);
  const first = await runRound(m.deps, OPTS, INITIAL_STATE);
  await runRound(m.deps, OPTS, first.state);
  assert.equal(m.alerts.length, 1);
  assert.equal(m.alerts[0]?.level, 'warn');
  assert.equal(m.alerts[0]?.headroomWei, parseEther('0.05').toString());

  const failing = mock([reading({ lockedWei: W - 1n })], { failAlert: true });
  const res = await runRound(failing.deps, OPTS, INITIAL_STATE);
  assert.equal(res.assessment.level, 'critical');
  assert.ok(failing.lines.some((l) => l.includes('alert failed: webhook answered HTTP 500')));
});

test('runRound: no alerts without a webhook', async () => {
  const m = mock([reading({ lockedWei: W - 1n })]);
  await runRound(m.deps, { ...OPTS, alerts: false }, INITIAL_STATE);
  assert.equal(m.alerts.length, 0);
});

test('planTopUp: the daily cap counts what earlier runs sent today', () => {
  const low = reading({ lockedWei: parseEther('20.05') });
  const a = assess(low);
  const cfg = { ...TOP_UP, maxDailyWei: parseEther('2') };
  const plan = planTopUp(a, low, cfg, 0n, parseEther('1.5'));
  assert.equal(plan.action === 'fund' && plan.amountWei, parseEther('0.5'));
  const done = planTopUp(a, low, cfg, 0n, parseEther('2'));
  assert.equal(done.action, 'skip');
  assert.match(done.action === 'skip' ? done.reason : '', /daily cap/);
});

test('planTopUp: no flag lifts the daily cap above the ceiling', () => {
  const low = reading({ lockedWei: parseEther('20.05'), ownerBalanceWei: parseEther('1000') });
  const cfg = { ...TOP_UP, maxTotalWei: parseEther('100'), maxDailyWei: parseEther('100') };
  assert.equal(planTopUp(assess(low), low, cfg, 0n, parseEther('25')).action, 'skip');
});

test('runRound: a top-up is counted in the ledger at broadcast, even when its receipt times out', async () => {
  const ledger = memoryLedger();
  const m = mock([reading({ lockedWei: parseEther('20.05') })], { receipt: 'timeout', ledger });
  const res = await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, INITIAL_STATE);
  assert.equal(ledger.total(), parseEther('1'));
  assert.equal(res.state.toppedUpWei, parseEther('1'));
  assert.ok(m.lines.some((l) => l.includes('timeout')));
});

test('runRound: a failed broadcast still counts, so a restart cannot exceed the cap', async () => {
  const ledger = memoryLedger();
  const m = mock([reading({ lockedWei: parseEther('20.05') })], { failBroadcast: true, ledger });
  await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, INITIAL_STATE);
  assert.equal(ledger.total(), parseEther('1'));
});

test('runRound: a new run (restart) respects what the ledger already holds for today', async () => {
  const ledger = memoryLedger(parseEther('9.5'));
  const m = mock([reading({ lockedWei: parseEther('20.05') })], { ledger });
  await runRound(m.deps, { ...OPTS, topUp: TOP_UP }, INITIAL_STATE);
  assert.deepEqual(m.funded, [parseEther('0.5')]);
});

test('fileLedger persists per UTC day and refuses a damaged file', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  let t = Date.UTC(2026, 11, 9, 23, 30);
  const path = join(dir, 'l.json');
  const a = fileLedger(path, () => t);
  a.add(parseEther('1'));
  a.add(parseEther('0.5'));
  assert.equal(fileLedger(path, () => t).today(), parseEther('1.5'));
  t += 3_600_000;
  assert.equal(utcDay(t), '2026-12-10');
  assert.equal(fileLedger(path, () => t).today(), 0n);
  writeFileSync(path, '{"days":{"x":"1"}}');
  assert.throws(() => fileLedger(path, () => t).today(), /not a valid top-up ledger/);
});
