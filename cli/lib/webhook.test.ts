import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseTopUp } from '../commands/watch.ts';
import { parseArgs } from './store.ts';
import { assertPublicTarget, isInternalAddress } from './webhook.ts';

test('internal addresses are refused, public ones allowed', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'not-an-ip',
  ]) {
    assert.equal(isInternalAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(isInternalAddress(ip), false, ip);
});

test('the webhook host is checked after DNS resolution', async () => {
  const resolveTo = (ips: string[]) => async () => ips;
  await assertPublicTarget(new URL('https://hooks.example.com/x'), resolveTo(['93.184.215.14']));
  await assert.rejects(
    assertPublicTarget(new URL('https://rebind.example.com/x'), resolveTo(['93.184.215.14', '127.0.0.1'])),
    /loopback, private or link-local/,
  );
  await assert.rejects(assertPublicTarget(new URL('https://[::1]/x')), /loopback/);
  await assert.rejects(assertPublicTarget(new URL('https://169.254.169.254/x')), /link-local/);
});

test('live top-ups need --yes; --dry-run does not', () => {
  const args = (s: string) => parseArgs(s.split(' '));
  assert.throws(() => parseTopUp(args('--top-up 1 --max-total 2')), /--yes/);
  assert.equal(parseTopUp(args('--top-up 1 --max-total 2 --dry-run'))?.dryRun, true);
  const live = parseTopUp(args('--top-up 1 --max-total 2 --yes'));
  assert.equal(live?.maxDailyWei, live?.maxTotalWei);
  assert.throws(() => parseTopUp(args('--top-up 1 --max-total 30 --max-daily 30 --yes')), /--max-daily/);
  assert.throws(() => parseTopUp(args('--top-up 3 --max-total 2 --yes')), /must not exceed/);
  assert.equal(parseTopUp(args('--once')), undefined);
});
