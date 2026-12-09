import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEther, type Address } from 'viem';

import { BusyError, createLimits, createRequestLimiter, createSerialLock, createWindow } from './limits.ts';
import { clientAddress, clientKey, missingKeys, parseSettings } from './settings.ts';

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const SETTINGS = {
  activationsPerMinute: 2,
  activationsPerHour: 3,
  activationsPerClientPerHour: 3,
  vouchersPerAddressPerHour: 2,
  vouchersPerHour: 3,
  dailyBudgetWei: parseEther('0.0005'),
};
const RESERVE = parseEther('0.0002');

function clock(start = 1_796_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test('sliding window frees slots as time passes', () => {
  const c = clock();
  const w = createWindow(2, 1_000, c.now);
  w.record();
  w.record();
  assert.equal(w.full(), true);
  c.advance(1_000);
  assert.equal(w.full(), false);
});

test('activations: one per address, per-minute cap, then per-hour cap', () => {
  const c = clock();
  const l = createLimits(SETTINGS, c.now);
  assert.equal(l.takeActivation(addr(1), 'ip1').ok, true);
  assert.equal(l.takeActivation(addr(1), 'ip1').ok, false);
  assert.equal(l.takeActivation(addr(2), 'ip2').ok, true);
  assert.equal(l.takeActivation(addr(3), 'ip3').ok, false);
  c.advance(60_000);
  assert.equal(l.takeActivation(addr(3), 'ip3').ok, true);
  c.advance(60_000);
  const hourly = l.takeActivation(addr(4), 'ip4');
  assert.equal(hourly.ok, false);
  assert.match(hourly.ok ? '' : hourly.reason, /this hour/);
  c.advance(3_600_000);
  assert.equal(l.takeActivation(addr(4), 'ip4').ok, true);
});

test('activations: a released address can be activated again', () => {
  const l = createLimits(SETTINGS, clock().now);
  l.takeActivation(addr(1), 'ip1');
  l.releaseActivation(addr(1));
  assert.equal(l.takeActivation(addr(1), 'ip1').ok, true);
});

test('vouchers: per address per hour, global per hour, and the daily fee budget', () => {
  const c = clock(Date.UTC(2026, 11, 9, 10));
  const l = createLimits({ ...SETTINGS, dailyBudgetWei: parseEther('1') }, c.now);
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, true);
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, true);
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, false);
  assert.equal(l.takeVoucher(addr(2), RESERVE).ok, true);
  assert.equal(l.takeVoucher(addr(3), RESERVE).ok, false);
  c.advance(3_600_000);
  assert.equal(l.takeVoucher(addr(3), RESERVE).ok, true);
});

test('daily budget: reserves the worst-case fee and resets at the next UTC day', () => {
  const c = clock(Date.UTC(2026, 11, 9, 23));
  const l = createLimits({ ...SETTINGS, vouchersPerHour: 100, vouchersPerAddressPerHour: 100 }, c.now);
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, true);
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, true);
  const over = l.takeVoucher(addr(1), RESERVE);
  assert.equal(over.ok, false);
  assert.match(over.ok ? '' : over.reason, /budget for today/);
  assert.equal(l.budgetLeftWei(), parseEther('0.0001'));
  c.advance(3_600_000);
  assert.equal(l.budgetLeftWei(), parseEther('0.0005'));
  assert.equal(l.takeVoucher(addr(1), RESERVE).ok, true);
});

test('serial lock runs tasks one at a time, in order, and survives a failure', async () => {
  const lock = createSerialLock();
  const order: string[] = [];
  const slow = (name: string, ms: number, fail = false) =>
    lock(async () => {
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    });
  const results = await Promise.allSettled([slow('a', 20, true), slow('b', 1), slow('c', 1)]);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.equal(results[0]?.status, 'rejected');
  assert.equal(results[2]?.status, 'fulfilled');
});

const KEYS = { DEMO_FUNDER_PRIVATE_KEY: 'x', QUOTA_MANAGER_PRIVATE_KEY: 'x', ISSUER_PRIVATE_KEY: 'x' };

test('settings: refuses to start without the key secrets and names only the missing variables', () => {
  // The main funder key is not enough: the demo uses its own low-balance key.
  assert.deepEqual(missingKeys({ FUNDER_PRIVATE_KEY: 'x' }), [
    'DEMO_FUNDER_PRIVATE_KEY',
    'QUOTA_MANAGER_PRIVATE_KEY',
    'ISSUER_PRIVATE_KEY',
  ]);
  assert.deepEqual(missingKeys({ ...KEYS }, 'v1'), ['SPONSOR_OWNER_PRIVATE_KEY']);
  assert.throws(() => parseSettings({}), /missing required secrets: DEMO_FUNDER_PRIVATE_KEY/);
});

test('settings: a public demo runs v2 only and refuses to hold the owner or main funder key', () => {
  const pub = { ...KEYS, DEMO_HOST: '0.0.0.0' };
  assert.equal(parseSettings(pub).isPublic, true);
  assert.equal(parseSettings(KEYS).isPublic, false);
  assert.throws(() => parseSettings({ ...pub, SPONSOR_OWNER_PRIVATE_KEY: 'x' }), /must not hold SPONSOR_OWNER/);
  assert.throws(() => parseSettings({ ...pub, FUNDER_PRIVATE_KEY: 'x' }), /must not hold FUNDER/);
  assert.throws(
    () =>
      parseSettings({ ...KEYS, SPONSOR_OWNER_PRIVATE_KEY: 'x', DEMO_POLICY: 'v1', DEMO_ALLOWED_HOSTS: 'a.example' }),
    /only on localhost/,
  );
  assert.equal(parseSettings({ ...KEYS, SPONSOR_OWNER_PRIVATE_KEY: 'x', DEMO_POLICY: 'v1' }).policy, 'v1');
  assert.throws(() => parseSettings({ ...KEYS, DEMO_POLICY: 'v3' }), /DEMO_POLICY/);
});

test('settings: defaults, Cloud Run PORT, allowed hosts and the kill switch', () => {
  const s = parseSettings(KEYS);
  assert.equal(s.host, '127.0.0.1');
  assert.equal(s.port, 8788);
  assert.equal(s.disabled, false);
  assert.equal(s.minHeadroomWei, parseEther('0.02'));
  assert.equal(s.dailyBudgetWei, parseEther('0.005'));
  const hosted = parseSettings({
    ...KEYS,
    PORT: '8080',
    DEMO_HOST: '0.0.0.0',
    DEMO_ALLOWED_HOSTS: 'Gasless.Example.com, demo.example.com',
    DEMO_DISABLED: 'true',
  });
  assert.equal(hosted.port, 8080);
  assert.equal(hosted.disabled, true);
  assert.equal(hosted.allowedHosts.has('gasless.example.com'), true);
  assert.equal(hosted.allowedHosts.has('localhost:8080'), true);
});

test('settings: rejects malformed values', () => {
  assert.throws(() => parseSettings({ ...KEYS, DEMO_DISABLED: 'maybe' }), /DEMO_DISABLED/);
  assert.throws(() => parseSettings({ ...KEYS, DEMO_DAILY_BUDGET_PHRS: '-1' }), /DEMO_DAILY_BUDGET_PHRS/);
  assert.throws(() => parseSettings({ ...KEYS, DEMO_ACTIVATIONS_PER_HOUR: '0' }), /DEMO_ACTIVATIONS_PER_HOUR/);
  assert.throws(() => parseSettings({ ...KEYS, DEMO_ALLOWED_HOSTS: 'evil.com/path' }), /DEMO_ALLOWED_HOSTS/);
  assert.throws(() => parseSettings({ ...KEYS, PORT: '99999' }), /PORT/);
});

test('activations: per-client cap counts one client across many wallets', () => {
  const c = clock();
  const l = createLimits(
    { ...SETTINGS, activationsPerMinute: 100, activationsPerHour: 100, activationsPerClientPerHour: 2 },
    c.now,
  );
  assert.equal(l.takeActivation(addr(1), 'ip').ok, true);
  assert.equal(l.takeActivation(addr(2), 'ip').ok, true);
  assert.equal(l.takeActivation(addr(3), 'ip').ok, false);
  assert.equal(l.takeActivation(addr(3), 'other').ok, true);
});

test('client address: spoofed X-Forwarded-For entries are ignored; only trusted hops count', () => {
  assert.equal(clientAddress('10.0.0.1', '1.2.3.4', 0), '10.0.0.1');
  // Cloud Run appends the real client last; anything before it came from the client.
  assert.equal(clientAddress('169.254.1.1', 'spoofed, 198.51.100.9', 1), '198.51.100.9');
  // Behind a Google HTTPS load balancer: client, then the balancer's own address.
  assert.equal(clientAddress('169.254.1.1', 'spoofed, 198.51.100.9, 35.191.0.1', 2), '198.51.100.9');
  assert.equal(clientAddress('169.254.1.1', undefined, 1), '169.254.1.1');
});

test('client key: IPv6 clients are keyed on their /64, IPv4-mapped addresses as IPv4', () => {
  assert.equal(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:0db8:0001:0002:0:0:0:9'), '2001:db8:1:2::/64');
  assert.equal(clientKey('::ffff:198.51.100.9'), '198.51.100.9');
  assert.equal(clientKey('198.51.100.9'), '198.51.100.9');
  assert.equal(clientAddress('x', 'a, 2001:db8:1:2::77', 1), '2001:db8:1:2::/64');
});

test('request limiter: per client and in all, before any route runs', () => {
  const c = clock();
  const take = createRequestLimiter({ perClientPerMinute: 2, globalPerMinute: 3, maxClients: 2 }, c.now);
  assert.equal(take('a').ok, true);
  assert.equal(take('a').ok, true);
  assert.equal(take('a').ok, false);
  assert.equal(take('b').ok, true);
  assert.equal(take('c').ok, false); // global 3 per minute reached
  c.advance(60_000);
  assert.equal(take('c').ok, true); // old clients pruned, room again
});

test('releaseVoucher returns today’s reservation only', () => {
  const c = clock();
  const l = createLimits({ ...SETTINGS, dailyBudgetWei: 10n }, c.now);
  assert.equal(l.takeVoucher(addr(1), 6n).ok, true);
  assert.equal(l.budgetLeftWei(), 4n);
  l.releaseVoucher(6n, c.now());
  assert.equal(l.budgetLeftWei(), 10n);
  assert.equal(l.takeVoucher(addr(1), 6n).ok, true);
  const at = c.now();
  c.advance(86_400_000);
  l.releaseVoucher(6n, at); // yesterday's: ignored
  assert.equal(l.budgetLeftWei(), 10n);
});

test('serial lock refuses work beyond its queue bound', async () => {
  const serial = createSerialLock(1);
  let release: () => void = () => undefined;
  const first = serial(() => new Promise<void>((r) => (release = r)));
  await assert.rejects(
    serial(async () => undefined),
    BusyError,
  );
  release();
  await first;
  await serial(async () => undefined);
});
