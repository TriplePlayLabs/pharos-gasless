import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BaseError, encodeErrorResult, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import type { Attribution } from './attribution.ts';
import type { QuotaSnapshot } from './evidence.ts';
import { explainV2Revert, forwarderAbi, grantTypedData, quotaGuardV2Abi, signGrant } from './v2.ts';
import {
  buildBoundaryCaseTable,
  buildBoundaryGrants,
  CONTROL_GAS_LIMIT,
  evaluateControlChecks,
  evaluateSessionOkChecks,
  PING_SELECTOR,
  planAccountQuota,
  PONG_SELECTOR,
  quotasUnchanged,
  serializeGrant,
  SESSION_GAS_LIMIT,
  shapeVerifyV2Evidence,
  V2_MAX_FEE,
  WRONG_CHAIN_ID,
  type BoundaryCaseResult,
  type ControlEvidence,
  type ManagerOnChain,
  type SessionOkEvidence,
  type V2Snapshot,
} from './verifyV2.ts';

const pad = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address;
const fakeHash = (byte: string): Hex => `0x${byte.repeat(32)}` as Hex;

const ZERO_QUOTA: QuotaSnapshot = {
  txLimit: 0,
  txUsed: 0,
  budgetWei: '0',
  spentWei: '0',
  lastSponsoredAt: 0,
};

const MANAGER: ManagerOnChain = {
  account: pad(0x4444),
  txLimit: 1,
  budgetWei: 250_000_000_000_000n,
  subCapWei: 2_500_000_000_000_000n,
  allocatedWei: 0n,
};

function makeAttribution(overrides: Partial<Attribution> = {}): Attribution {
  return {
    hash: fakeHash('ab'),
    explorer: `https://atlantic.pharosscan.xyz/tx/${fakeHash('ab')}`,
    type: '0x53',
    block: '35000000',
    status: 'success',
    sender: pad(0xb),
    designatedPayer: pad(0x501),
    gasLimit: '200000',
    gasUsed: '95000',
    effectiveGasPrice: '1000000000',
    feeWei: '95000000000000',
    valueWei: '0',
    senderBalanceBefore: '1',
    senderBalanceAfter: '1',
    senderDeltaWei: '0',
    senderFeeChargedWei: '0',
    vault: {
      lockedBefore: '20600000000000000000',
      lockedAfter: '20599905000000000000',
      deltaWei: '-95000000000000',
      sponsoredFeesInBlockWei: '95000000000000',
      sponsoredTxsInBlock: 1,
      otherVaultWritesInBlock: 0,
      settlementMatches: true,
    },
    paidBy: 'payer vault',
    logs: 2,
    explanation: 'vault paid',
    ...overrides,
  };
}

function makeSnapshot(block: string, quotaA: QuotaSnapshot, quotaB: QuotaSnapshot): V2Snapshot {
  return {
    block,
    accounts: [
      { role: 'ACCOUNT_A', address: pad(0xa), exists: true, nonce: '1', balanceWei: '1000', quota: quotaA },
      { role: 'ACCOUNT_B', address: pad(0xb), exists: true, nonce: '1', balanceWei: '1000', quota: quotaB },
      { role: 'ACCOUNT_C', address: pad(0xc), exists: true, nonce: '1', balanceWei: '1000', quota: ZERO_QUOTA },
    ],
    sessionKey: { address: pad(0x5e55), exists: true, nonce: '1', balanceWei: '1', quota: ZERO_QUOTA },
    sessionCounterPings: { ACCOUNT_A: '1', sessionKey: '0' },
    vault: { payer: pad(0x501), lockedWei: '20600000000000000000', shortfallWei: '0' },
  };
}

test('boundary case table has 13 unique cases covering session, voucher, quota, manager and headroom', () => {
  const table = buildBoundaryCaseTable();
  assert.equal(table.length, 13);
  const ids = table.map((c) => c.id);
  assert.equal(new Set(ids).size, 13);
  assert.deepEqual(ids, ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'V1', 'V2', 'V3', 'Q1', 'Q2', 'Q3']);

  const byId = Object.fromEntries(table.map((c) => [c.id, c]));
  assert.equal(byId.S1?.expectedForwarderCheck, 'Expired');
  assert.equal(byId.S2?.expectedForwarderCheck, 'SelectorNotGranted');
  assert.equal(byId.S3?.expectedForwarderCheck, 'TargetNotAllowed');
  assert.equal(byId.S4?.expectedForwarderCheck, 'Revoked');
  assert.equal(byId.S5?.expectedForwarderCheck, 'TxLimitReached');
  assert.equal(byId.S6?.expectedForwarderCheck, 'BadSignature');
  assert.equal(byId.S7?.expectedForwarderCheck, 'BadSignature');
  assert.equal(byId.V1?.expected, 'Denied(VoucherInvalid)');
  assert.equal(byId.V2?.expected, 'Denied(VoucherInvalid)');
  assert.equal(byId.V3?.expected, 'Denied(VoucherInvalid)');
  assert.equal(byId.Q1?.expected, 'Denied(NoQuota)');
  assert.equal(byId.Q2?.kind, 'direct-activate');
  assert.equal(byId.Q2?.expected, 'AccountNotNew');
  assert.equal(byId.Q3?.kind, 'preflight-eth_call');
  assert.equal(byId.Q3?.expected, 'PoolCapAboveHeadroom');
});

test('boundary grants isolate each session check and sign cleanly to the main account', async () => {
  const mainKey = generatePrivateKey();
  const mainAddr = privateKeyToAddress(mainKey);
  const sessionKey = pad(0x5e55);
  const forwarder = pad(0xf0f0);
  const sponsor = pad(0x501);
  const sessionCounter = pad(0xc1);
  const counter = pad(0xc2);
  const nowSec = 1_800_000_000n;
  const maxFeeWei = SESSION_GAS_LIMIT * V2_MAX_FEE;

  const grants = buildBoundaryGrants({
    account: mainAddr,
    sessionKey,
    sessionCounter,
    counter,
    nowSec,
    baseNonce: 500n,
    maxFeeWei,
  });

  // Distinct nonces so revoking or spending one never collides with another.
  const nonces = Object.values(grants).map((g) => g.nonce);
  assert.equal(new Set(nonces).size, 7);

  assert.equal(grants.valid.maxTxs, 1);
  assert.equal(grants.valid.target, sessionCounter);
  assert.deepEqual(grants.valid.selectors, [PING_SELECTOR]);
  assert.ok(grants.valid.validUntil > nowSec);

  assert.ok(grants.expired.validUntil < nowSec);
  assert.deepEqual(grants.selectorNotInGrant.selectors, [PONG_SELECTOR]);
  assert.equal(grants.targetNotInGrant.target, counter);

  // Valid signature recovers to main account on the real domain, not on wrong chain or wrong forwarder.
  const sigValid = await signGrant(grants.valid, forwarder, 688689, mainKey);
  assert.equal(
    await recoverTypedDataAddress({ ...grantTypedData(grants.valid, forwarder, 688689), signature: sigValid }),
    mainAddr,
  );

  const sigWrongChain = await signGrant(grants.wrongChain, forwarder, WRONG_CHAIN_ID, mainKey);
  assert.notEqual(
    await recoverTypedDataAddress({
      ...grantTypedData(grants.wrongChain, forwarder, 688689),
      signature: sigWrongChain,
    }),
    mainAddr,
  );

  const sigWrongFwd = await signGrant(grants.wrongForwarder, sponsor, 688689, mainKey);
  assert.notEqual(
    await recoverTypedDataAddress({
      ...grantTypedData(grants.wrongForwarder, forwarder, 688689),
      signature: sigWrongFwd,
    }),
    mainAddr,
  );

  const json = serializeGrant(grants.valid);
  assert.equal(json.nonce, '500');
  assert.equal(json.maxFeeWei, maxFeeWei.toString());
});

test('planAccountQuota is idempotent and respects AccountNotNew, manager subCap and poolCap', () => {
  const needed = 250_000_000_000_000n;
  const poolCap = 500_000_000_000_000_000n;

  // Fresh account -> quota manager activate()
  const p1 = planAccountQuota({
    label: 'ACCOUNT_A',
    current: ZERO_QUOTA,
    neededTxs: 1,
    neededBudgetWei: needed,
    manager: MANAGER,
    hasManagerKey: true,
    poolCapWei: poolCap,
    totalAllocatedWei: 0n,
  });
  assert.equal(p1.action, 'activate');

  // Already has enough remaining quota -> no-op
  const p2 = planAccountQuota({
    label: 'ACCOUNT_A',
    current: { txLimit: 2, txUsed: 1, budgetWei: '500000000000000', spentWei: '200000000000000', lastSponsoredAt: 100 },
    neededTxs: 1,
    neededBudgetWei: needed,
    manager: MANAGER,
    hasManagerKey: true,
    poolCapWei: poolCap,
    totalAllocatedWei: 500_000_000_000_000n,
  });
  assert.equal(p2.action, 'none');

  // Existing exhausted account -> NEVER activate(), uses owner setAccount() raising above usage
  const p3 = planAccountQuota({
    label: 'ACCOUNT_A',
    current: { txLimit: 1, txUsed: 1, budgetWei: '250000000000000', spentWei: '250000000000000', lastSponsoredAt: 100 },
    neededTxs: 1,
    neededBudgetWei: needed,
    manager: MANAGER,
    hasManagerKey: true,
    poolCapWei: poolCap,
    totalAllocatedWei: 250_000_000_000_000n,
  });
  assert.equal(p3.action, 'setAccount');
  if (p3.action === 'setAccount') {
    assert.equal(p3.txLimit, 2);
    assert.equal(p3.budgetWei, 500_000_000_000_000n);
  }

  // Fresh account when manager sub-cap is full -> falls back to owner setAccount()
  const p4 = planAccountQuota({
    label: 'ACCOUNT_B',
    current: ZERO_QUOTA,
    neededTxs: 1,
    neededBudgetWei: needed,
    manager: { ...MANAGER, allocatedWei: MANAGER.subCapWei },
    hasManagerKey: true,
    poolCapWei: poolCap,
    totalAllocatedWei: MANAGER.subCapWei,
  });
  assert.equal(p4.action, 'setAccount');

  // Exceeding poolCap throws clearly
  assert.throws(
    () =>
      planAccountQuota({
        label: 'ACCOUNT_B',
        current: ZERO_QUOTA,
        neededTxs: 1,
        neededBudgetWei: needed,
        manager: MANAGER,
        hasManagerKey: true,
        poolCapWei: 100n,
        totalAllocatedWei: 0n,
      }),
    /pool cap/,
  );
});

test('evaluateControlChecks and evaluateSessionOkChecks enforce every assertion', () => {
  const controlRes = CONTROL_GAS_LIMIT * V2_MAX_FEE;
  const qBefore: QuotaSnapshot = {
    txLimit: 1,
    txUsed: 0,
    budgetWei: '250000000000000',
    spentWei: '0',
    lastSponsoredAt: 0,
  };
  const qAfterControl: QuotaSnapshot = {
    txLimit: 1,
    txUsed: 1,
    budgetWei: '250000000000000',
    spentWei: controlRes.toString(),
    lastSponsoredAt: 1000,
  };
  const okControl = evaluateControlChecks({
    attribution: makeAttribution(),
    quotaBefore: qBefore,
    quotaAfter: qAfterControl,
    expectedReservationWei: controlRes,
  });
  assert.equal(okControl.pass, true);

  const badControl = evaluateControlChecks({
    attribution: makeAttribution({ senderFeeChargedWei: '1' }),
    quotaBefore: qBefore,
    quotaAfter: qAfterControl,
    expectedReservationWei: controlRes,
  });
  assert.equal(badControl.pass, false);
  assert.equal(badControl.checks.senderPaidZero, false);

  const sessionRes = SESSION_GAS_LIMIT * V2_MAX_FEE;
  const qAfterSession: QuotaSnapshot = {
    txLimit: 1,
    txUsed: 1,
    budgetWei: '250000000000000',
    spentWei: sessionRes.toString(),
    lastSponsoredAt: 1001,
  };
  const okSession = evaluateSessionOkChecks({
    attribution: makeAttribution({ sender: pad(0x5e55) }),
    pingsBefore: { main: 0n, sessionKey: 0n },
    pingsAfter: { main: 1n, sessionKey: 0n },
    mainQuotaBefore: qBefore,
    mainQuotaAfter: qAfterSession,
    sessionKeyQuotaAfter: ZERO_QUOTA,
    expectedReservationWei: sessionRes,
  });
  assert.equal(okSession.pass, true);

  // Fails if SessionCounter credited sessionKey or sessionKey got a quota
  const badSession = evaluateSessionOkChecks({
    attribution: makeAttribution({ sender: pad(0x5e55) }),
    pingsBefore: { main: 0n, sessionKey: 0n },
    pingsAfter: { main: 0n, sessionKey: 1n },
    mainQuotaBefore: qBefore,
    mainQuotaAfter: qAfterSession,
    sessionKeyQuotaAfter: qBefore,
    expectedReservationWei: sessionRes,
  });
  assert.equal(badSession.pass, false);
  assert.equal(badSession.checks.counterCreditedMain, false);
  assert.equal(badSession.checks.counterDidNotCreditSessionKey, false);
  assert.equal(badSession.checks.sessionKeyHasNoQuota, false);
});

test('shapeVerifyV2Evidence checks the boundariesMovedNoQuota invariant and summarizes results', () => {
  const qA: QuotaSnapshot = {
    txLimit: 1,
    txUsed: 1,
    budgetWei: '250000000000000',
    spentWei: '250000000000000',
    lastSponsoredAt: 10,
  };
  const qB: QuotaSnapshot = {
    txLimit: 1,
    txUsed: 1,
    budgetWei: '250000000000000',
    spentWei: '200000000000000',
    lastSponsoredAt: 11,
  };
  assert.equal(quotasUnchanged({ A: qA, B: qB }, { A: qA, B: qB }), true);
  assert.equal(quotasUnchanged({ A: qA }, { A: { ...qA, txUsed: 2 } }), false);

  const control: ControlEvidence = {
    id: 'CONTROL',
    title: 'control',
    payer: pad(0x501),
    sender: pad(0xb),
    admission: 'accepted',
    hash: fakeHash('01'),
    quotaBefore: ZERO_QUOTA,
    quotaAfter: qB,
    vaultCheck: 'ok',
    checks: { statusSuccess: true, senderPaidZero: true, vaultPaid: true, settlementMatches: true, quotaCharged: true },
    pass: true,
  };
  const sessionOk: SessionOkEvidence = {
    id: 'SESSION_OK',
    title: 'session ok',
    payer: pad(0x501),
    sender: pad(0x5e55),
    quotaHolder: pad(0xa),
    grant: {},
    grantDigest: fakeHash('02'),
    admission: 'accepted',
    hash: fakeHash('03'),
    sessionCounterPingsBefore: { main: '0', sessionKey: '0' },
    sessionCounterPingsAfter: { main: '1', sessionKey: '0' },
    mainQuotaBefore: ZERO_QUOTA,
    mainQuotaAfter: qA,
    sessionKeyQuotaAfter: ZERO_QUOTA,
    vaultCheck: 'ok',
    checks: {
      statusSuccess: true,
      senderPaidZero: true,
      vaultPaid: true,
      settlementMatches: true,
      counterCreditedMain: true,
      counterDidNotCreditSessionKey: true,
      mainQuotaCharged: true,
      sessionKeyHasNoQuota: true,
    },
    pass: true,
  };
  const cases: BoundaryCaseResult[] = buildBoundaryCaseTable().map((m) => ({
    id: m.id,
    group: m.group,
    kind: m.kind,
    title: m.title,
    caller: pad(0x1),
    expected: m.expected,
    observedReason: m.expected,
    block: '35000010',
    pass: true,
  }));

  const snap = makeSnapshot('35000005', qA, qB);
  const shaped = shapeVerifyV2Evidence({
    generatedAt: '2026-12-17T00:00:00.000Z',
    chainId: 688689,
    contracts: {
      sponsorV2: pad(0x501),
      forwarder: pad(0xf0f0),
      sessionCounter: pad(0xc1),
      counter: pad(0xc2),
      quotaManager: pad(0x4444),
    },
    policy: {
      maxGasPerCall: '250000',
      cooldownSeconds: '60',
      maxFeePerGas: '2000000000',
      allowValue: false,
      poolCapWei: '500000000000000000',
      maxPoolCapWei: '600000000000000000',
    },
    sessionKey: pad(0x5e55),
    setup: { actions: [] },
    snapshots: { initial: snap, afterSetup: snap, afterSponsored: snap, final: snap },
    sponsored: { control, sessionOk },
    cases,
  });
  assert.equal(shaped.allPassed, true);
  assert.equal(shaped.evidence.invariants.boundariesMovedNoQuota, true);
  assert.match(shaped.evidence.summary, /2\/2 sponsored \+ 13\/13 boundary cases/);

  // If a boundary moved A's quota, allPassed becomes false even if every individual case passed.
  const driftedFinal = makeSnapshot('35000020', { ...qA, txUsed: 2 }, qB);
  const drifted = shapeVerifyV2Evidence({
    ...shaped.evidence,
    snapshots: { initial: snap, afterSetup: snap, afterSponsored: snap, final: driftedFinal },
  });
  assert.equal(drifted.allPassed, false);
  assert.equal(drifted.evidence.invariants.boundariesMovedNoQuota, false);
});

test('explainV2Revert decodes QuotaGuardSponsorV2 and SessionForwarder custom errors', () => {
  const errWithData = (data: Hex): BaseError => {
    const e = new BaseError('execution reverted');
    (e as unknown as { data: Hex }).data = data;
    return e;
  };
  assert.equal(
    explainV2Revert(errWithData(encodeErrorResult({ abi: quotaGuardV2Abi, errorName: 'Denied', args: [18] }))),
    'Denied(SessionInvalid)',
  );
  assert.equal(
    explainV2Revert(errWithData(encodeErrorResult({ abi: quotaGuardV2Abi, errorName: 'AccountNotNew' }))),
    'AccountNotNew',
  );
  assert.equal(
    explainV2Revert(
      errWithData(encodeErrorResult({ abi: quotaGuardV2Abi, errorName: 'PoolCapAboveHeadroom', args: [101n, 100n] })),
    ),
    'PoolCapAboveHeadroom(101, 100)',
  );
  assert.equal(
    explainV2Revert(errWithData(encodeErrorResult({ abi: forwarderAbi, errorName: 'SessionDenied', args: [2] }))),
    'SessionDenied(Expired)',
  );
});
