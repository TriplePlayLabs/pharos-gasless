import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEther, type Address } from 'viem';

import { createLimits, createSerialLock, createWindow } from './limits.ts';
import { clientAddress, missingKeys, parseSettings } from './settings.ts';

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

const KEYS = { DEMO_FUNDER_PRIVATE_KEY: 'x', SPONSOR_OWNER_PRIVATE_KEY: 'x', ISSUER_PRIVATE_KEY: 'x' };

test('settings: refuses to start without the key secrets and names only the missing variables', () => {
  // The main funder key is not enough: the demo uses its own low-balance key.
  assert.deepEqual(missingKeys({ FUNDER_PRIVATE_KEY: 'x' }), [
    'DEMO_FUNDER_PRIVATE_KEY',
    'SPONSOR_OWNER_PRIVATE_KEY',
    'ISSUER_PRIVATE_KEY',
  ]);
  assert.throws(() => parseSettings({}), /missing required secrets: DEMO_FUNDER_PRIVATE_KEY/);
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
