import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, parseEther, parseGwei, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import type { Attribution } from '../../cli/lib/attribution.ts';
import { signSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';
import {
  createApi,
  DISABLED_MESSAGE,
  LOW_VAULT_MESSAGE,
  type ApiResponse,
  type ChainDeps,
  type DemoConfig,
} from './api.ts';
import { pingCall } from './calls.ts';
import { createLimits } from './limits.ts';

const SPONSOR: Address = '0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa';
const COUNTER: Address = '0x409cc749cD3797DCb7398D675F9DcD49a4422170';
// Derived at run time so the repository holds no key literal; used only in this test.
const BURNER_KEY = keccak256(toHex('gasless demo api test burner'));
const BURNER = privateKeyToAddress(BURNER_KEY);
const HASH: Hex = `0x${'ab'.repeat(32)}`;

const CFG: DemoConfig = {
  chainId: 688_689,
  sponsor: SPONSOR,
  explorer: 'https://atlantic.pharosscan.xyz',
  disabled: false,
  minHeadroomWei: parseEther('0.02'),
  quota: { txLimit: 1, budgetWei: parseEther('0.00025') },
  gasLimit: 200_000n,
  maxFeePerGas: parseGwei('1'),
  voucherTtlSeconds: 600,
  publicInfo: { counter: COUNTER },
};

const LIMITS = {
  activationsPerMinute: 3,
  activationsPerHour: 20,
  activationsPerClientPerHour: 3,
  vouchersPerAddressPerHour: 3,
  vouchersPerHour: 30,
  dailyBudgetWei: parseEther('0.005'),
};

interface Calls {
  activated: Address[];
  quotas: Address[];
  broadcasts: Hex[];
}

function chain(over: Partial<ChainDeps> = {}, calls: Calls = { activated: [], quotas: [], broadcasts: [] }) {
  const deps: ChainDeps = {
    vault: async () => ({ lockedWei: parseEther('20.05'), waterLevelWei: parseEther('20'), pendingWithdrawalWei: 0n }),
    pool: async () => ({ totalAllocatedWei: parseEther('0.01'), poolCapWei: parseEther('0.02') }),
    accountExists: async () => false,
    activate: async (a) => {
      calls.activated.push(a);
      return `0x${'01'.repeat(32)}`;
    },
    setQuota: async (a) => {
      calls.quotas.push(a);
      return `0x${'02'.repeat(32)}`;
    },
    nonceOf: async () => 0n,
    issueVoucher: async () => `0x${'cd'.repeat(105)}`,
    simulate: async () => ({ accepted: true, detail: 'returned true' }),
    broadcast: async (raw) => {
      calls.broadcasts.push(raw);
      return { admitted: true, hash: HASH, status: 'success', block: 7n };
    },
    report: async (hash) =>
      ({
        hash,
        block: '7',
        status: 'success',
        sender: BURNER,
        designatedPayer: SPONSOR,
        gasUsed: '90000',
        feeWei: '90000000000000',
        senderBalanceBefore: '1',
        senderBalanceAfter: '1',
        senderFeeChargedWei: '0',
        vault: { lockedBefore: '2', lockedAfter: '1', deltaWei: '-90000000000000', settlementMatches: true },
        paidBy: 'payer vault',
      }) as unknown as Attribution,
    now: () => 1_796_000_000_000,
    ...over,
  };
  return { deps, calls };
}

function api(over: Partial<ChainDeps> = {}, cfg: DemoConfig = CFG) {
  const { deps, calls } = chain(over);
  const handle = createApi(cfg, deps, createLimits(LIMITS, deps.now), {
    plain: async () => ({ to: COUNTER, data: pingCall() }),
  });
  const post = (path: string, body: unknown, client = '203.0.113.7') =>
    handle({ method: 'POST', path, query: new URLSearchParams(), body, client });
  const get = (path: string, q = '') =>
    handle({ method: 'GET', path, query: new URLSearchParams(q), body: null, client: '203.0.113.7' });
  return { post, get, calls };
}

const data = (r: ApiResponse): Record<string, unknown> => {
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  return (r.body as { data: Record<string, unknown> }).data;
};
const error = (r: ApiResponse): string => (r.body as { error: string }).error;

async function signFrom(fieldsJson: Record<string, unknown>, over: Partial<SponsoredTxFields> = {}): Promise<Hex> {
  const f = fieldsJson as Record<string, string>;
  const fields: SponsoredTxFields = {
    chainId: BigInt(f.chainId ?? 0),
    nonce: BigInt(f.nonce ?? 0),
    maxPriorityFeePerGas: BigInt(f.maxPriorityFeePerGas ?? 0),
    maxFeePerGas: BigInt(f.maxFeePerGas ?? 0),
    gasLimit: BigInt(f.gasLimit ?? 0),
    to: f.to as Address,
    value: 0n,
    data: f.data as Hex,
    accessList: [],
    payer: f.payer as Address,
    payerData: f.payerData as Hex,
    ...over,
  };
  return (await signSponsoredTx(fields, BURNER_KEY)).raw;
}

test('full flow: activate, voucher, send, report; the server sees only the address and the signed tx', async () => {
  const { post, get, calls } = api();
  const act = data(await post('/api/activate', { address: BURNER }));
  assert.equal(act.existedBefore, false);
  assert.deepEqual(calls.activated, [BURNER]);
  assert.deepEqual(calls.quotas, [BURNER]);

  const v = data(await post('/api/voucher', { address: BURNER, mode: 'plain' }));
  const fields = v.fields as Record<string, string>;
  assert.equal(fields.to, COUNTER);
  assert.equal(fields.payer, SPONSOR);
  assert.equal(fields.data, pingCall());
  assert.equal(fields.gasLimit, '200000');

  const sent = data(await post('/api/send', { raw: await signFrom(fields) }));
  assert.equal(sent.hash, HASH);
  assert.equal(calls.broadcasts.length, 1);

  const report = data(await get('/api/report', `hash=${HASH}`));
  assert.equal(report.senderPaidWei, '0');
  assert.equal(report.vaultPaidWei, '90000000000000');
  assert.equal(report.paidBy, 'payer vault');
});

test('activation skips the 1 wei transfer for an account that already exists', async () => {
  const { post, calls } = api({ accountExists: async () => true });
  const act = data(await post('/api/activate', { address: BURNER }));
  assert.equal(act.existedBefore, true);
  assert.deepEqual(calls.activated, []);
});

test('input validation: bad address, bad JSON shape, unknown mode', async () => {
  const { post } = api();
  assert.equal((await post('/api/activate', { address: '0x1234' })).status, 400);
  assert.equal((await post('/api/activate', ['x'])).status, 400);
  assert.equal((await post('/api/activate', null)).status, 400);
  await post('/api/activate', { address: BURNER });
  assert.equal((await post('/api/voucher', { address: BURNER, mode: 'other' })).status, 400);
  assert.equal((await post('/api/send', { raw: 'nope' })).status, 400);
  assert.equal((await post('/api/send', { raw: '0x53c0' })).status, 400);
});

test('order is enforced: voucher before activation and send before voucher are refused', async () => {
  const { post } = api();
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
  await post('/api/activate', { address: BURNER });
  const raw = await signFrom({
    chainId: '688689',
    nonce: '0',
    maxPriorityFeePerGas: '0',
    maxFeePerGas: '1000000000',
    gasLimit: '200000',
    to: COUNTER,
    data: pingCall(),
    payer: SPONSOR,
    payerData: '0x',
  });
  assert.equal((await post('/api/send', { raw })).status, 409);
});

test('the server relays only the call it prepared, with its voucher', async () => {
  const { post, calls } = api();
  await post('/api/activate', { address: BURNER });
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  for (const over of [
    { to: SPONSOR },
    { data: '0xdeadbeef' as Hex },
    { payerData: '0x' as Hex },
    { gasLimit: 250_000n },
    { maxFeePerGas: parseGwei('2') },
    { chainId: 1n },
  ]) {
    const res = await post('/api/send', { raw: await signFrom(fields, over) });
    assert.equal(
      res.status,
      400,
      JSON.stringify(over, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)),
    );
  }
  assert.equal(calls.broadcasts.length, 0);
});

test('one sponsored transaction per wallet', async () => {
  const { post } = api();
  await post('/api/activate', { address: BURNER });
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  data(await post('/api/send', { raw: await signFrom(fields) }));
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
  assert.equal((await post('/api/send', { raw: await signFrom(fields) })).status, 409);
});

test('kill switch: every new request is refused with a plain message, and config says why', async () => {
  const { post, get } = api({}, { ...CFG, disabled: true });
  const res = await post('/api/activate', { address: BURNER });
  assert.equal(res.status, 503);
  assert.equal(error(res), DISABLED_MESSAGE);
  const cfg = data(await get('/api/config'));
  assert.equal(cfg.available, false);
  assert.equal(cfg.unavailableReason, DISABLED_MESSAGE);
});

test('vault floor: below the headroom floor the server refuses and says so plainly', async () => {
  let locked = parseEther('20.05');
  const { post, get } = api({
    vault: async () => ({ lockedWei: locked, waterLevelWei: parseEther('20'), pendingWithdrawalWei: 0n }),
  });
  assert.equal(data(await get('/api/config')).available, true);
  data(await post('/api/activate', { address: BURNER }));
  locked = parseEther('20.019');
  const res = await post('/api/voucher', { address: BURNER });
  assert.equal(res.status, 503);
  assert.equal(error(res), LOW_VAULT_MESSAGE);
});

test('a pending withdrawal pauses the demo', async () => {
  const { post } = api({
    vault: async () => ({ lockedWei: parseEther('25'), waterLevelWei: parseEther('20'), pendingWithdrawalWei: 1n }),
  });
  assert.equal((await post('/api/activate', { address: BURNER })).status, 503);
});

test('a full pool is refused before anything is sent', async () => {
  const { post, calls } = api({
    pool: async () => ({ totalAllocatedWei: parseEther('0.0199'), poolCapWei: parseEther('0.02') }),
  });
  assert.equal((await post('/api/activate', { address: BURNER })).status, 503);
  assert.deepEqual(calls.activated, []);
});

test('the same address cannot be activated twice; a failed activation frees the slot', async () => {
  const { post } = api();
  data(await post('/api/activate', { address: BURNER }));
  assert.equal((await post('/api/activate', { address: BURNER })).status, 429);

  let fail = true;
  const flaky = api({
    activate: async () => {
      if (fail) throw new Error('rpc timeout at https://internal');
      return HASH;
    },
  });
  const res = await flaky.post('/api/activate', { address: BURNER });
  assert.equal(res.status, 500);
  assert.doesNotMatch(error(res), /internal|timeout/);
  fail = false;
  data(await flaky.post('/api/activate', { address: BURNER }));
});

test('a refusal predicted by the willPay simulation stops before signing', async () => {
  const { post } = api({ simulate: async () => ({ accepted: false, detail: 'Denied(NoQuota)' }) });
  await post('/api/activate', { address: BURNER });
  const res = await post('/api/voucher', { address: BURNER });
  assert.equal(res.status, 409);
  assert.match(error(res), /NoQuota/);
});

test('a node refusal is reported and nothing is marked as sent', async () => {
  const { post } = api({ broadcast: async () => ({ admitted: false, error: 'errcode: 164' }) });
  await post('/api/activate', { address: BURNER });
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  const res = await post('/api/send', { raw: await signFrom(fields) });
  assert.equal(res.status, 502);
  assert.match(error(res), /164/);
});

test('reports only on transactions this server sent', async () => {
  const { get } = api();
  assert.equal((await get('/api/report', `hash=${HASH}`)).status, 404);
  assert.equal((await get('/api/report', 'hash=0x12')).status, 404);
});

test('unknown routes are 404', async () => {
  const { get } = api();
  assert.equal((await get('/api/nothing')).status, 404);
});
