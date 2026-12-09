import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, keccak256, parseEther, parseGwei, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';

import type { Attribution } from '../../cli/lib/attribution.ts';
import { signSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';
import { forwarderAbi } from '../../cli/lib/v2.ts';
import {
  createApi,
  DISABLED_MESSAGE,
  HAS_QUOTA_MESSAGE,
  LOW_VAULT_MESSAGE,
  POOL_FULL_MESSAGE,
  PROTECTED_MESSAGE,
  type ApiResponse,
  type ChainDeps,
  type DemoConfig,
} from './api.ts';
import { pingCall } from './calls.ts';
import { createLimits } from './limits.ts';
import { activationMessage } from './proof.ts';
import type { QuotaState } from './types.ts';

const SPONSOR: Address = '0x501F837E92d1c62230E6393251C63f1f736CdB73';
const COUNTER: Address = '0x409cc749cD3797DCb7398D675F9DcD49a4422170';
const FORWARDER: Address = '0xEB2e6487a97b0781D0136294B9884b56EE1F9edf';
const SESSION_COUNTER: Address = '0x06701cFc806a3239AdD1815D53d7D0B5d0b116B1';
const PROTECTED: Address = '0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01';
// Derived at run time so the repository holds no key literal; used only in this test.
const BURNER_KEY = keccak256(toHex('gasless demo api test burner'));
const BURNER = privateKeyToAddress(BURNER_KEY);
const MAIN_KEY = keccak256(toHex('gasless demo api test main wallet'));
const MAIN = privateKeyToAddress(MAIN_KEY);
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const NOW = 1_796_000_000_000;
const FRESH: QuotaState = { txLimit: 0, txUsed: 0, budgetWei: 0n, spentWei: 0n, lastSponsoredAt: 0 };

const CFG: DemoConfig = {
  chainId: 688_689,
  sponsor: SPONSOR,
  counter: COUNTER,
  policy: 'v2',
  explorer: 'https://atlantic.pharosscan.xyz',
  disabled: false,
  minHeadroomWei: parseEther('0.02'),
  quota: { txLimit: 1, budgetWei: parseEther('0.00025') },
  gasLimit: 200_000n,
  maxFeePerGas: parseGwei('1'),
  voucherTtlSeconds: 600,
  activationTtlSeconds: 900,
  proofDomains: new Set(['pharos-gasless.tripleplaylabs.com', 'localhost:8788']),
  protectedAddresses: new Set([PROTECTED.toLowerCase()]),
  publicInfo: { forwarder: FORWARDER, sessionCounter: SESSION_COUNTER },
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
  expired: Address[];
  broadcasts: Hex[];
  reports: number;
}

function chain(over: Partial<ChainDeps> = {}) {
  const calls: Calls = { activated: [], quotas: [], expired: [], broadcasts: [], reports: 0 };
  const clock = { t: NOW };
  const deps: ChainDeps = {
    vault: async () => ({ lockedWei: parseEther('20.05'), waterLevelWei: parseEther('20'), pendingWithdrawalWei: 0n }),
    pool: async () => ({
      totalAllocatedWei: parseEther('0.01'),
      poolCapWei: parseEther('0.02'),
      managerLeftWei: parseEther('0.0025'),
    }),
    quotaOf: async () => FRESH,
    accountExists: async () => false,
    activate: async (a) => {
      calls.activated.push(a);
      return `0x${'01'.repeat(32)}`;
    },
    grantQuota: async (a) => {
      calls.quotas.push(a);
      return `0x${'02'.repeat(32)}`;
    },
    expireQuota: async (a) => {
      calls.expired.push(a);
      return `0x${'03'.repeat(32)}`;
    },
    nonceOf: async () => 0n,
    issueVoucher: async () => `0x${'cd'.repeat(105)}`,
    simulate: async () => ({ accepted: true, detail: 'returned true' }),
    broadcast: async (raw) => {
      calls.broadcasts.push(raw);
      return { admitted: true, hash: HASH, status: 'success', block: 7n };
    },
    report: async (hash) => {
      calls.reports++;
      return {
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
      } as unknown as Attribution;
    },
    now: () => clock.t,
    ...over,
  };
  return { deps, calls, clock };
}

function api(over: Partial<ChainDeps> = {}, cfg: DemoConfig = CFG, session = true) {
  const { deps, calls, clock } = chain(over);
  const limits = createLimits(LIMITS, deps.now);
  const instance = createApi(
    cfg,
    deps,
    limits,
    session ? { session: { forwarder: FORWARDER, sessionCounter: SESSION_COUNTER } } : {},
  );
  const post = (path: string, body: unknown, client = '203.0.113.7') =>
    instance.handle({ method: 'POST', path, query: new URLSearchParams(), body, client });
  const get = (path: string, q = '') =>
    instance.handle({ method: 'GET', path, query: new URLSearchParams(q), body: null, client: '203.0.113.7' });
  return { post, get, calls, clock, limits, sweep: instance.sweep, recover: instance.recover };
}

/** The body the page sends to /api/activate, with the holder's proof (and the session key's, in session mode). */
async function activation(
  holderKey: Hex = BURNER_KEY,
  sender: Address = BURNER,
  mode = 'plain',
  issuedAt = NOW / 1000,
  senderKey: Hex = BURNER_KEY,
  domain = 'pharos-gasless.tripleplaylabs.com',
) {
  const holder = privateKeyToAddress(holderKey);
  const message = activationMessage({ domain, holder, sender, chainId: 688_689, issuedAt });
  const proof = await privateKeyToAccount(holderKey).signMessage({ message });
  const senderProof = await privateKeyToAccount(senderKey).signMessage({ message });
  return { mode, address: sender, account: holder, domain, issuedAt, proof, senderProof };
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
  const act = data(await post('/api/activate', await activation()));
  assert.equal(act.existedBefore, false);
  assert.deepEqual(calls.activated, [BURNER]);
  assert.deepEqual(calls.quotas, [BURNER]);

  const v = data(await post('/api/voucher', { address: BURNER }));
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
  const act = data(await post('/api/activate', await activation()));
  assert.equal(act.existedBefore, true);
  assert.deepEqual(calls.activated, []);
});

test('input validation: bad address, bad JSON shape, unknown mode', async () => {
  const { post } = api();
  assert.equal((await post('/api/activate', { ...(await activation()), address: '0x1234' })).status, 400);
  assert.equal((await post('/api/activate', ['x'])).status, 400);
  assert.equal((await post('/api/activate', null)).status, 400);
  await post('/api/activate', await activation());
  for (const mode of ['other', '__proto__', 'constructor', 'toString']) {
    assert.equal((await post('/api/activate', { ...(await activation()), mode })).status, 400, mode);
  }
  assert.equal((await post('/api/send', { raw: 'nope' })).status, 400);
  assert.equal((await post('/api/send', { raw: '0x53c0' })).status, 400);
});

test('order is enforced: voucher before activation and send before voucher are refused', async () => {
  const { post } = api();
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
  await post('/api/activate', await activation());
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
  await post('/api/activate', await activation());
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
  await post('/api/activate', await activation());
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  data(await post('/api/send', { raw: await signFrom(fields) }));
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
  assert.equal((await post('/api/send', { raw: await signFrom(fields) })).status, 409);
});

test('kill switch: every new request is refused with a plain message, and config says why', async () => {
  const { post, get } = api({}, { ...CFG, disabled: true });
  const res = await post('/api/activate', await activation());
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
  data(await post('/api/activate', await activation()));
  locked = parseEther('20.019');
  const res = await post('/api/voucher', { address: BURNER });
  assert.equal(res.status, 503);
  assert.equal(error(res), LOW_VAULT_MESSAGE);
});

test('a pending withdrawal pauses the demo', async () => {
  const { post } = api({
    vault: async () => ({ lockedWei: parseEther('25'), waterLevelWei: parseEther('20'), pendingWithdrawalWei: 1n }),
  });
  assert.equal((await post('/api/activate', await activation())).status, 503);
});

test('a full pool or a spent manager sub-cap is refused before anything is sent', async () => {
  for (const pool of [
    { totalAllocatedWei: parseEther('0.0199'), poolCapWei: parseEther('0.02') },
    { totalAllocatedWei: 0n, poolCapWei: parseEther('0.02'), managerLeftWei: parseEther('0.0002') },
  ]) {
    const { post, calls } = api({ pool: async () => pool });
    const res = await post('/api/activate', await activation());
    assert.equal(res.status, 503);
    assert.equal(error(res), POOL_FULL_MESSAGE);
    assert.deepEqual(calls.activated, []);
  }
});

test('the same address cannot be activated twice; a failed activation frees the slot', async () => {
  const { post } = api();
  data(await post('/api/activate', await activation()));
  assert.equal((await post('/api/activate', await activation())).status, 409);

  let fail = true;
  const flaky = api({
    activate: async () => {
      if (fail) throw new Error('rpc timeout at https://internal');
      return HASH;
    },
  });
  const res = await flaky.post('/api/activate', await activation());
  assert.equal(res.status, 500);
  assert.doesNotMatch(error(res), /internal|timeout/);
  fail = false;
  data(await flaky.post('/api/activate', await activation()));
});

test('a refusal predicted by the willPay simulation stops before signing', async () => {
  const { post } = api({ simulate: async () => ({ accepted: false, detail: 'Denied(NoQuota)' }) });
  await post('/api/activate', await activation());
  const res = await post('/api/voucher', { address: BURNER });
  assert.equal(res.status, 409);
  assert.match(error(res), /NoQuota/);
});

test('a node refusal is reported and nothing is marked as sent', async () => {
  const { post } = api({ broadcast: async () => ({ admitted: false, error: 'errcode: 164' }) });
  await post('/api/activate', await activation());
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

// ------------------------------------------------------------------ review fixes (H1, M4, M5, L8, L9)

test('H1: an address that already has a quota is refused and nothing is sent', async () => {
  for (const q of [
    { ...FRESH, txLimit: 20, budgetWei: parseEther('0.005') },
    { ...FRESH, txLimit: 20, txUsed: 1, budgetWei: parseEther('0.005'), spentWei: 1n, lastSponsoredAt: 1 },
    { ...FRESH, lastSponsoredAt: 1 },
  ]) {
    const { post, calls } = api({ quotaOf: async () => q });
    const res = await post('/api/activate', await activation());
    assert.equal(res.status, 409);
    assert.equal(error(res), HAS_QUOTA_MESSAGE);
    assert.deepEqual(calls.quotas, []);
    assert.deepEqual(calls.activated, []);
  }
});

test('H1: deployment and role addresses are never activated', async () => {
  const { post, calls } = api();
  const res = await post('/api/activate', { ...(await activation()), address: PROTECTED });
  assert.equal(res.status, 403);
  assert.equal(error(res), PROTECTED_MESSAGE);
  assert.deepEqual(calls.quotas, []);
});

test('M5: activation needs a fresh signature from the wallet itself', async () => {
  const { post, calls } = api();
  const other = await activation(MAIN_KEY, BURNER);
  assert.equal((await post('/api/activate', { ...other, account: undefined })).status, 401);
  const stale = await activation(BURNER_KEY, BURNER, 'plain', NOW / 1000 - 301);
  assert.equal((await post('/api/activate', stale)).status, 401);
  assert.equal((await post('/api/activate', { ...(await activation()), proof: undefined })).status, 400);
  assert.deepEqual(calls.quotas, []);
  data(await post('/api/activate', await activation()));
});

test('L8: two activations racing for the last quota: the second is refused inside the queue', async () => {
  let allocated = parseEther('0.0196');
  const { post, calls } = api({
    pool: async () => ({ totalAllocatedWei: allocated, poolCapWei: parseEther('0.02') }),
    grantQuota: async (a) => {
      allocated += parseEther('0.00025');
      calls.quotas.push(a);
      return HASH;
    },
  });
  const otherKey = keccak256(toHex('second burner'));
  const [a, b] = await Promise.all([
    post('/api/activate', await activation()),
    post('/api/activate', await activation(otherKey, privateKeyToAddress(otherKey)), '198.51.100.9'),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 503]);
  assert.equal(calls.quotas.length, 1);
});

test('M5: a refused voucher gives its daily-budget reservation back', async () => {
  const { post, limits } = api({ simulate: async () => ({ accepted: false, detail: 'Denied(NoQuota)' }) });
  await post('/api/activate', await activation());
  const before = limits.budgetLeftWei();
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
  assert.equal(limits.budgetLeftWei(), before);
});

test('M5: an expired unsent voucher is released, and an unused activation is expired on chain', async () => {
  const { post, limits, sweep, clock, calls } = api();
  await post('/api/activate', await activation());
  const before = limits.budgetLeftWei();
  data(await post('/api/voucher', { address: BURNER }));
  assert.ok(limits.budgetLeftWei() < before);
  clock.t += 601_000;
  await sweep();
  assert.equal(limits.budgetLeftWei(), before);
  data(await post('/api/voucher', { address: BURNER })); // a new voucher is allowed after expiry
  clock.t += 900_000;
  await sweep();
  assert.deepEqual(calls.expired, [BURNER]);
  assert.equal((await post('/api/voucher', { address: BURNER })).status, 409);
});

test('M5: a sent transaction is never expired', async () => {
  const { post, sweep, clock, calls } = api();
  await post('/api/activate', await activation());
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  data(await post('/api/send', { raw: await signFrom(fields) }));
  clock.t += 3_600_001;
  await sweep();
  assert.deepEqual(calls.expired, []);
});

test('M5: after a restart, unused quotas this demo gave are expired; used ones are kept', async () => {
  const used = privateKeyToAddress(keccak256(toHex('used')));
  const { recover, calls } = api({
    quotaOf: async (a) =>
      a === used
        ? { ...FRESH, txLimit: 1, txUsed: 1, budgetWei: 1n, spentWei: 1n }
        : { ...FRESH, txLimit: 1, budgetWei: 1n },
  });
  await recover([BURNER, used]);
  assert.deepEqual(calls.expired, [BURNER]);
});

test('M4: a report is read from the chain at most once per hash per minute', async () => {
  const { post, get, calls, clock } = api();
  await post('/api/activate', await activation());
  const fields = data(await post('/api/voucher', { address: BURNER })).fields as Record<string, unknown>;
  data(await post('/api/send', { raw: await signFrom(fields) }));
  await Promise.all([get('/api/report', `hash=${HASH}`), get('/api/report', `hash=${HASH}`)]);
  data(await get('/api/report', `hash=${HASH}`));
  assert.equal(calls.reports, 1);
  clock.t += 60_001;
  data(await get('/api/report', `hash=${HASH}`));
  assert.equal(calls.reports, 2);
});

test('M4: the write queue is bounded; overflow gets a plain busy answer', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const { post } = api({
    grantQuota: async () => {
      await gate;
      return HASH;
    },
  });
  const keys = Array.from({ length: 12 }, (_, i) => keccak256(toHex(`queue ${i}`)));
  const pending = keys.map(async (k, i) =>
    post('/api/activate', await activation(k, privateKeyToAddress(k)), `198.51.100.${i}`),
  );
  await new Promise((r) => setTimeout(r, 20));
  release();
  const statuses = (await Promise.all(pending)).map((r) => r.status);
  assert.ok(statuses.includes(503) || statuses.includes(429), statuses.join(','));
  assert.ok(statuses.filter((s) => s === 200).length <= 9);
});

test('session mode: the main wallet proves itself, signs the grant, and the session key sends execute()', async () => {
  const { post, calls } = api();
  data(await post('/api/activate', await activation(MAIN_KEY, BURNER, 'session')));
  assert.deepEqual(calls.quotas, [MAIN]);
  assert.deepEqual(calls.activated, [BURNER]);

  const { typedData } = data(await post('/api/grant', { address: BURNER })) as { typedData: Record<string, never> };
  const td = typedData as unknown as {
    domain: never;
    types: never;
    primaryType: 'Grant';
    message: Record<string, unknown>;
  };
  assert.equal(td.message.account, MAIN);
  assert.equal(td.message.sessionKey, BURNER);
  assert.equal(td.message.target, SESSION_COUNTER);
  const message = {
    ...td.message,
    validUntil: BigInt(td.message.validUntil as string),
    maxFeeWei: BigInt(td.message.maxFeeWei as string),
    nonce: BigInt(td.message.nonce as string),
  };
  const signature = await privateKeyToAccount(MAIN_KEY).signTypedData({ ...td, message } as never);

  const wrong = await privateKeyToAccount(BURNER_KEY).signTypedData({ ...td, message } as never);
  assert.equal((await post('/api/voucher', { address: BURNER, signature: wrong })).status, 400);

  const v = data(await post('/api/voucher', { address: BURNER, signature }));
  const fields = v.fields as Record<string, string>;
  assert.equal(fields.to, FORWARDER);
  const decoded = decodeFunctionData({ abi: forwarderAbi, data: fields.data as Hex });
  assert.equal(decoded.functionName, 'execute');
  assert.equal(decoded.args[1], signature);
  assert.equal(decoded.args[2], pingCall());
  data(await post('/api/send', { raw: await signFrom(fields) }));
});

test('session mode: the main wallet and the session key must differ, and plain stages get no grant', async () => {
  const { post } = api();
  assert.equal((await post('/api/activate', await activation(BURNER_KEY, BURNER, 'session'))).status, 400);
  await post('/api/activate', await activation());
  assert.equal((await post('/api/grant', { address: BURNER })).status, 409);
  const noSession = api({}, CFG, false);
  assert.equal((await noSession.post('/api/activate', await activation(MAIN_KEY, BURNER, 'session'))).status, 400);
});

// ------------------------------------------------------------------ re-review fixes (B1, M7, L13, L14)

test('B1: parallel voucher requests for one wallet reserve the daily budget once', async () => {
  const { post, limits } = api();
  await post('/api/activate', await activation());
  const before = limits.budgetLeftWei();
  const results = await Promise.all([1, 2, 3].map(() => post('/api/voucher', { address: BURNER })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal(limits.budgetLeftWei(), before - CFG.gasLimit * CFG.maxFeePerGas);
});

test('B1: two main wallets racing for one session key: only one gets a quota', async () => {
  const { post, calls } = api();
  const otherMain = keccak256(toHex('another main wallet'));
  const results = await Promise.all([
    post('/api/activate', await activation(MAIN_KEY, BURNER, 'session')),
    post('/api/activate', await activation(otherMain, BURNER, 'session'), '198.51.100.9'),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(calls.quotas.length, 1);
});

test('B1: periodic recovery leaves tracked wallets to the sweep and expires only untracked ones', async () => {
  const lost = privateKeyToAddress(keccak256(toHex('lost in a restart')));
  const granted = new Set<Address>([lost]);
  const { post, recover, calls } = api({
    quotaOf: async (a) => (granted.has(a) ? { ...FRESH, txLimit: 1, budgetWei: 1n } : FRESH),
    grantQuota: async (a) => {
      granted.add(a);
      return HASH;
    },
  });
  data(await post('/api/activate', await activation()));
  await recover([BURNER, lost]);
  assert.deepEqual(calls.expired, [lost]);
  data(await post('/api/voucher', { address: BURNER })); // the tracked wallet carries on
});

test('M7: a refused voucher (limit reached) costs no fresh vault read', async () => {
  let vaultReads = 0;
  const { post } = api({
    vault: async () => {
      vaultReads++;
      return { lockedWei: parseEther('20.05'), waterLevelWei: parseEther('20'), pendingWithdrawalWei: 0n };
    },
    simulate: async () => ({ accepted: false, detail: 'Denied(NoQuota)' }),
  });
  await post('/api/activate', await activation());
  for (let i = 0; i < 3; i++) await post('/api/voucher', { address: BURNER }); // three refusals use the hourly cap
  const reads = vaultReads;
  const res = await post('/api/voucher', { address: BURNER });
  assert.equal(res.status, 429);
  assert.equal(vaultReads, reads);
});

test('L13: the proof must name a site this server serves', async () => {
  const { post } = api();
  const elsewhere = await activation(BURNER_KEY, BURNER, 'plain', NOW / 1000, BURNER_KEY, 'evil.example');
  assert.equal((await post('/api/activate', elsewhere)).status, 401);
  const tampered = { ...(await activation()), domain: 'localhost:8788' };
  assert.equal((await post('/api/activate', tampered)).status, 401);
  data(
    await post(
      '/api/activate',
      await activation(BURNER_KEY, BURNER, 'plain', NOW / 1000, BURNER_KEY, 'localhost:8788'),
    ),
  );
});

test('L14: in session mode the session key must sign too', async () => {
  const { post, calls } = api();
  const wrongSender = await activation(MAIN_KEY, BURNER, 'session', NOW / 1000, MAIN_KEY);
  assert.equal((await post('/api/activate', wrongSender)).status, 401);
  assert.equal(
    (await post('/api/activate', { ...(await activation(MAIN_KEY, BURNER, 'session')), senderProof: undefined }))
      .status,
    400,
  );
  assert.deepEqual(calls.quotas, []);
});
