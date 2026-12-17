// Pure types, grant builders, quota setup planner, case table and evidence shaper for `pnpm gasless verify-v2`.
import { encodeFunctionData, parseEther, parseGwei, toFunctionSelector, type Address, type Hex } from 'viem';

import { counterAbi } from './abi.ts';
import type { Attribution } from './attribution.ts';
import type { AccountSnapshot, QuotaSnapshot } from './evidence.ts';
import type { Deployment } from './store.ts';
import { sessionCounterAbi, type Grant, type SessionCheck, type V2ReceiptEvents } from './v2.ts';

export const VERIFY_V2_EVIDENCE = 'evidence/verify-v2.json';

/** Every transaction sent by verify-v2 uses 1 gwei, matching Atlantic's base fee and the vault's cap. */
export const V2_MAX_FEE = parseGwei('1');
/** Direct GaslessCounter.ping(1) sponsored gas limit (uses ~90k gas; reserves 0.0002 PHRS). */
export const CONTROL_GAS_LIMIT = 200_000n;
/** SessionForwarder.execute -> SessionCounter.ping(1) gas limit (fits policy cap 250k and 0.00025 PHRS activation). */
export const SESSION_GAS_LIMIT = 250_000n;
/** Small gas float for roles that send direct transactions at 1 gwei (revoke, boundary willPay, activate). */
export const V2_ACCOUNT_FLOAT = parseEther('0.001');
/** Gas float sent to the session key AFTER SESSION_OK so it can pay for its direct boundary calls. */
export const SESSION_BOUNDARY_FLOAT = parseEther('0.001');
export const GRANT_TTL_SECONDS = 600n;
export const VOUCHER_TTL_SECONDS = 600n;
export const WRONG_CHAIN_ID = 1;

export const PING_SELECTOR: Hex = toFunctionSelector('ping(uint256)');
export const PONG_SELECTOR: Hex = toFunctionSelector('pong(uint256)');

const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

export const counterPingCall = (n: bigint): Hex =>
  encodeFunctionData({ abi: counterAbi, functionName: 'ping', args: [n] });

export const sessionPingCall = (n: bigint): Hex =>
  encodeFunctionData({ abi: sessionCounterAbi, functionName: 'ping', args: [n] });

export type V2Deployment = NonNullable<Deployment['v2']>;

export function requireV2Deployment(d: Deployment): V2Deployment {
  if (!d.v2) throw new Error('no v2 deployment in deployments/atlantic.json: run pnpm gasless deploy-v2 first');
  return d.v2;
}

// ------------------------------------------------------------------ idempotent quota setup planner

export interface ManagerOnChain {
  readonly account: Address;
  readonly txLimit: number;
  readonly budgetWei: bigint;
  readonly subCapWei: bigint;
  readonly allocatedWei: bigint;
}

export interface QuotaPlanInput {
  readonly label: string;
  readonly current: QuotaSnapshot;
  readonly neededTxs: number;
  readonly neededBudgetWei: bigint;
  readonly manager: ManagerOnChain;
  readonly hasManagerKey: boolean;
  readonly poolCapWei: bigint;
  readonly totalAllocatedWei: bigint;
}

export type QuotaPlan =
  | { readonly action: 'none'; readonly reason: string }
  | { readonly action: 'activate'; readonly txLimit: number; readonly budgetWei: bigint; readonly reason: string }
  | { readonly action: 'setAccount'; readonly txLimit: number; readonly budgetWei: bigint; readonly reason: string };

export function isFreshQuota(q: QuotaSnapshot): boolean {
  return (
    q.txLimit === 0 &&
    q.txUsed === 0 &&
    BigInt(q.budgetWei) === 0n &&
    BigInt(q.spentWei) === 0n &&
    q.lastSponsoredAt === 0
  );
}

/**
 * Decides the smallest idempotent setup action so an account can run one sponsored transaction without
 * touching an existing quota in a way QuotaGuardSponsorV2 forbids (AccountNotNew / BelowUsage / poolCap).
 */
export function planAccountQuota(input: QuotaPlanInput): QuotaPlan {
  const { current, neededTxs, neededBudgetWei, manager, hasManagerKey, poolCapWei, totalAllocatedWei, label } = input;
  const curBudget = BigInt(current.budgetWei);
  const curSpent = BigInt(current.spentWei);
  const txLeft = current.txLimit - current.txUsed;
  const weiLeft = curBudget - curSpent;

  if (txLeft >= neededTxs && weiLeft >= neededBudgetWei) {
    return { action: 'none', reason: `already has ${txLeft} tx and ${weiLeft} wei remaining` };
  }

  if (isFreshQuota(current)) {
    const canActivate =
      hasManagerKey &&
      manager.account !== ZERO_ADDRESS &&
      manager.txLimit >= neededTxs &&
      manager.budgetWei >= neededBudgetWei &&
      manager.allocatedWei + manager.budgetWei <= manager.subCapWei &&
      totalAllocatedWei + manager.budgetWei <= poolCapWei;
    if (canActivate) {
      return {
        action: 'activate',
        txLimit: manager.txLimit,
        budgetWei: manager.budgetWei,
        reason: `new account: quota manager activates (${manager.txLimit} tx, ${manager.budgetWei} wei)`,
      };
    }
    if (totalAllocatedWei + neededBudgetWei > poolCapWei) {
      throw new Error(
        `${label} needs ${neededBudgetWei} wei quota, but pool cap ${poolCapWei} only has ${poolCapWei - totalAllocatedWei} wei left`,
      );
    }
    return {
      action: 'setAccount',
      txLimit: neededTxs,
      budgetWei: neededBudgetWei,
      reason: `new account: owner sets small quota (${neededTxs} tx, ${neededBudgetWei} wei)`,
    };
  }

  // Account already exists (used or partial quota): activate() would revert with AccountNotNew.
  const nextTxLimit = Math.max(current.txLimit, current.txUsed + neededTxs);
  const minBudget = curSpent + neededBudgetWei;
  const nextBudgetWei = curBudget >= minBudget ? curBudget : minBudget;
  const nextTotal = totalAllocatedWei - curBudget + nextBudgetWei;
  if (nextTotal > poolCapWei) {
    throw new Error(
      `${label} quota top-up to ${nextBudgetWei} wei exceeds poolCapWei ${poolCapWei} (total would be ${nextTotal})`,
    );
  }
  return {
    action: 'setAccount',
    txLimit: nextTxLimit,
    budgetWei: nextBudgetWei,
    reason: `existing account: owner raises quota to ${nextTxLimit} tx, ${nextBudgetWei} wei`,
  };
}

// ------------------------------------------------------------------ session grant builders

export interface SessionGrantParams {
  readonly account: Address;
  readonly sessionKey: Address;
  readonly target: Address;
  readonly selectors?: readonly Hex[];
  readonly validUntil: bigint;
  readonly maxTxs?: number;
  readonly maxFeeWei: bigint;
  readonly nonce: bigint;
}

export function buildSessionGrant(p: SessionGrantParams): Grant {
  return {
    account: p.account,
    sessionKey: p.sessionKey,
    target: p.target,
    selectors: p.selectors ?? [PING_SELECTOR],
    validUntil: p.validUntil,
    maxTxs: p.maxTxs ?? 1,
    maxFeeWei: p.maxFeeWei,
    nonce: p.nonce,
  };
}

export interface BoundaryGrants {
  readonly valid: Grant;
  readonly expired: Grant;
  readonly selectorNotInGrant: Grant;
  readonly targetNotInGrant: Grant;
  readonly revoked: Grant;
  readonly wrongChain: Grant;
  readonly wrongForwarder: Grant;
}

export function buildBoundaryGrants(p: {
  readonly account: Address;
  readonly sessionKey: Address;
  readonly sessionCounter: Address;
  readonly counter: Address;
  readonly nowSec: bigint;
  readonly baseNonce: bigint;
  readonly maxFeeWei: bigint;
}): BoundaryGrants {
  const validUntil = p.nowSec + GRANT_TTL_SECONDS;
  const base = { account: p.account, sessionKey: p.sessionKey, maxFeeWei: p.maxFeeWei };
  return {
    valid: buildSessionGrant({ ...base, target: p.sessionCounter, validUntil, maxTxs: 1, nonce: p.baseNonce }),
    expired: buildSessionGrant({
      ...base,
      target: p.sessionCounter,
      validUntil: p.nowSec - 60n,
      nonce: p.baseNonce + 1n,
    }),
    // SessionForwarder allowlists (sessionCounter, ping); a grant listing only [pong] isolates SelectorNotGranted.
    selectorNotInGrant: buildSessionGrant({
      ...base,
      target: p.sessionCounter,
      selectors: [PONG_SELECTOR],
      validUntil,
      nonce: p.baseNonce + 2n,
    }),
    // GaslessCounter.ping is allowlisted on QuotaGuardSponsorV2 for direct calls, but NOT on SessionForwarder.
    targetNotInGrant: buildSessionGrant({
      ...base,
      target: p.counter,
      selectors: [PING_SELECTOR],
      validUntil,
      nonce: p.baseNonce + 3n,
    }),
    revoked: buildSessionGrant({ ...base, target: p.sessionCounter, validUntil, nonce: p.baseNonce + 4n }),
    wrongChain: buildSessionGrant({ ...base, target: p.sessionCounter, validUntil, nonce: p.baseNonce + 5n }),
    wrongForwarder: buildSessionGrant({ ...base, target: p.sessionCounter, validUntil, nonce: p.baseNonce + 6n }),
  };
}

export function serializeGrant(g: Grant): Record<string, unknown> {
  return {
    account: g.account,
    sessionKey: g.sessionKey,
    target: g.target,
    selectors: [...g.selectors],
    validUntil: g.validUntil.toString(),
    maxTxs: g.maxTxs,
    maxFeeWei: g.maxFeeWei.toString(),
    nonce: g.nonce.toString(),
  };
}

// ------------------------------------------------------------------ boundary case table

export type BoundaryCaseId = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'V1' | 'V2' | 'V3' | 'Q1' | 'Q2' | 'Q3';
export type BoundaryGroup =
  | 'S: session grant boundaries'
  | 'V: v2 exact-action voucher boundaries'
  | 'Q: quota, manager and vault headroom boundaries';
export type BoundaryKind = 'direct-willPay' | 'direct-activate' | 'preflight-eth_call';
export type CallerLabel = 'sessionKey' | 'ACCOUNT_B' | 'ACCOUNT_C' | 'QUOTA_MANAGER' | 'SPONSOR_OWNER';

export interface BoundaryCaseMeta {
  readonly id: BoundaryCaseId;
  readonly group: BoundaryGroup;
  readonly kind: BoundaryKind;
  readonly title: string;
  readonly callerLabel: CallerLabel;
  readonly expected: string;
  readonly expectedForwarderCheck?: SessionCheck;
  readonly dependsOnPriorTx?: string;
}

const GROUP_S: BoundaryGroup = 'S: session grant boundaries';
const GROUP_V: BoundaryGroup = 'V: v2 exact-action voucher boundaries';
const GROUP_Q: BoundaryGroup = 'Q: quota, manager and vault headroom boundaries';

export function buildBoundaryCaseTable(): readonly BoundaryCaseMeta[] {
  return [
    {
      id: 'S1',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Session grant expired',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'Expired',
    },
    {
      id: 'S2',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Selector not in session grant (grant allows pong, call invokes ping)',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'SelectorNotGranted',
    },
    {
      id: 'S3',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Target not allowed for session grants (GaslessCounter instead of SessionCounter)',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'TargetNotAllowed',
    },
    {
      id: 'S4',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Session grant revoked by main account via revoke(nonce)',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'Revoked',
      dependsOnPriorTx: 'ACCOUNT_A calls SessionForwarder.revoke(nonce)',
    },
    {
      id: 'S5',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Session grant replayed beyond its maxTxs cap (reuses SESSION_OK grant)',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'TxLimitReached',
      dependsOnPriorTx: 'SESSION_OK consumes the grant (maxTxs = 1)',
    },
    {
      id: 'S6',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: `Session grant signed for another chain (chainId ${WRONG_CHAIN_ID})`,
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'BadSignature',
    },
    {
      id: 'S7',
      group: GROUP_S,
      kind: 'direct-willPay',
      title: 'Session grant signed for another forwarder address',
      callerLabel: 'sessionKey',
      expected: 'Denied(SessionInvalid)',
      expectedForwarderCheck: 'BadSignature',
    },
    {
      id: 'V1',
      group: GROUP_V,
      kind: 'direct-willPay',
      title: 'v2 voucher calldata mismatch (voucher signed for ping(1), request calls ping(2))',
      callerLabel: 'ACCOUNT_B',
      expected: 'Denied(VoucherInvalid)',
    },
    {
      id: 'V2',
      group: GROUP_V,
      kind: 'direct-willPay',
      title: 'v2 voucher gasLimit mismatch (voucher signed for 100,000, request asks 200,000)',
      callerLabel: 'ACCOUNT_B',
      expected: 'Denied(VoucherInvalid)',
    },
    {
      id: 'V3',
      group: GROUP_V,
      kind: 'direct-willPay',
      title: 'v2 voucher maxFeePerGas mismatch (voucher signed for 1 gwei, request offers 2 gwei)',
      callerLabel: 'ACCOUNT_B',
      expected: 'Denied(VoucherInvalid)',
    },
    {
      id: 'Q1',
      group: GROUP_Q,
      kind: 'direct-willPay',
      title: 'Account C with no v2 quota asks with its own valid v2 voucher',
      callerLabel: 'ACCOUNT_C',
      expected: 'Denied(NoQuota)',
    },
    {
      id: 'Q2',
      group: GROUP_Q,
      kind: 'direct-activate',
      title: 'Quota manager cannot activate an account that already has a quota',
      callerLabel: 'QUOTA_MANAGER',
      expected: 'AccountNotNew',
      dependsOnPriorTx: 'ACCOUNT_A already holds a v2 quota after setup',
    },
    {
      id: 'Q3',
      group: GROUP_Q,
      kind: 'preflight-eth_call',
      title: 'setPoolCap above vault headroom (maxPoolCap + 1) is refused',
      callerLabel: 'SPONSOR_OWNER',
      expected: 'PoolCapAboveHeadroom',
    },
  ];
}

// ------------------------------------------------------------------ check evaluators & invariants

export interface ControlChecks {
  readonly statusSuccess: boolean;
  readonly senderPaidZero: boolean;
  readonly vaultPaid: boolean;
  readonly settlementMatches: boolean;
  readonly quotaCharged: boolean;
}

export function evaluateControlChecks(input: {
  readonly attribution?: Attribution;
  readonly quotaBefore: QuotaSnapshot;
  readonly quotaAfter: QuotaSnapshot;
  readonly expectedReservationWei: bigint;
}): { readonly checks: ControlChecks; readonly pass: boolean } {
  const a = input.attribution;
  const checks: ControlChecks = {
    statusSuccess: a?.status === 'success',
    senderPaidZero: a?.senderFeeChargedWei === '0',
    vaultPaid: a?.paidBy === 'payer vault',
    settlementMatches: a?.vault?.settlementMatches === true,
    quotaCharged:
      input.quotaAfter.txUsed === input.quotaBefore.txUsed + 1 &&
      BigInt(input.quotaAfter.spentWei) - BigInt(input.quotaBefore.spentWei) === input.expectedReservationWei,
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

export interface SessionOkChecks {
  readonly statusSuccess: boolean;
  readonly senderPaidZero: boolean;
  readonly vaultPaid: boolean;
  readonly settlementMatches: boolean;
  readonly counterCreditedMain: boolean;
  readonly counterDidNotCreditSessionKey: boolean;
  readonly mainQuotaCharged: boolean;
  readonly sessionKeyHasNoQuota: boolean;
}

export function evaluateSessionOkChecks(input: {
  readonly attribution?: Attribution;
  readonly pingsBefore: { readonly main: bigint; readonly sessionKey: bigint };
  readonly pingsAfter: { readonly main: bigint; readonly sessionKey: bigint };
  readonly mainQuotaBefore: QuotaSnapshot;
  readonly mainQuotaAfter: QuotaSnapshot;
  readonly sessionKeyQuotaAfter: QuotaSnapshot;
  readonly expectedReservationWei: bigint;
}): { readonly checks: SessionOkChecks; readonly pass: boolean } {
  const a = input.attribution;
  const checks: SessionOkChecks = {
    statusSuccess: a?.status === 'success',
    senderPaidZero: a?.senderFeeChargedWei === '0',
    vaultPaid: a?.paidBy === 'payer vault',
    settlementMatches: a?.vault?.settlementMatches === true,
    counterCreditedMain: input.pingsAfter.main === input.pingsBefore.main + 1n,
    counterDidNotCreditSessionKey: input.pingsAfter.sessionKey === 0n,
    mainQuotaCharged:
      input.mainQuotaAfter.txUsed === input.mainQuotaBefore.txUsed + 1 &&
      BigInt(input.mainQuotaAfter.spentWei) - BigInt(input.mainQuotaBefore.spentWei) === input.expectedReservationWei,
    sessionKeyHasNoQuota: isFreshQuota(input.sessionKeyQuotaAfter),
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

export function quotaEqual(a: QuotaSnapshot, b: QuotaSnapshot): boolean {
  return (
    a.txLimit === b.txLimit &&
    a.txUsed === b.txUsed &&
    a.budgetWei === b.budgetWei &&
    a.spentWei === b.spentWei &&
    a.lastSponsoredAt === b.lastSponsoredAt
  );
}

export function quotasUnchanged(
  before: Readonly<Record<string, QuotaSnapshot>>,
  after: Readonly<Record<string, QuotaSnapshot>>,
): boolean {
  const keys = Object.keys(before);
  if (keys.length !== Object.keys(after).length) return false;
  return keys.every((k) => {
    const b = before[k];
    const a = after[k];
    return b !== undefined && a !== undefined && quotaEqual(b, a);
  });
}

// ------------------------------------------------------------------ evidence shaping

export interface SetupAction {
  readonly label: string;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly detail: string;
}

export interface V2Snapshot {
  readonly block: string;
  readonly accounts: readonly AccountSnapshot[];
  readonly sessionKey: {
    readonly address: Address;
    readonly exists: boolean;
    readonly nonce: string;
    readonly balanceWei: string;
    readonly quota: QuotaSnapshot;
  };
  readonly sessionCounterPings: {
    readonly ACCOUNT_A: string;
    readonly sessionKey: string;
  };
  readonly vault: Record<string, string>;
}

export interface ControlEvidence {
  readonly id: 'CONTROL';
  readonly title: string;
  readonly payer: Address;
  readonly sender: Address;
  readonly admission: 'accepted' | 'rejected';
  readonly rpcError?: string;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly attribution?: Attribution;
  readonly quotaBefore: QuotaSnapshot;
  readonly quotaAfter: QuotaSnapshot;
  readonly events?: V2ReceiptEvents;
  readonly vaultCheck: string;
  readonly checks: ControlChecks;
  readonly pass: boolean;
}

export interface SessionOkEvidence {
  readonly id: 'SESSION_OK';
  readonly title: string;
  readonly payer: Address;
  readonly sender: Address;
  readonly quotaHolder: Address;
  readonly grant: Record<string, unknown>;
  readonly grantDigest: Hex;
  readonly admission: 'accepted' | 'rejected';
  readonly rpcError?: string;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly attribution?: Attribution;
  readonly sessionCounterPingsBefore: { readonly main: string; readonly sessionKey: string };
  readonly sessionCounterPingsAfter: { readonly main: string; readonly sessionKey: string };
  readonly mainQuotaBefore: QuotaSnapshot;
  readonly mainQuotaAfter: QuotaSnapshot;
  readonly sessionKeyQuotaAfter: QuotaSnapshot;
  readonly events?: V2ReceiptEvents;
  readonly vaultCheck: string;
  readonly checks: SessionOkChecks;
  readonly pass: boolean;
}

export interface BoundaryCaseResult {
  readonly id: BoundaryCaseId;
  readonly group: BoundaryGroup;
  readonly kind: BoundaryKind;
  readonly title: string;
  readonly caller: Address;
  readonly expected: string;
  readonly expectedForwarderCheck?: SessionCheck;
  readonly observedReason: string;
  readonly forwarderCheck?: string;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly block: string;
  readonly status?: 'success' | 'reverted';
  readonly gasUsed?: string;
  readonly feePaidBySenderWei?: string;
  readonly setupTx?: { readonly label: string; readonly hash: Hex; readonly explorer: string; readonly block: string };
  readonly requestedPoolCapWei?: string;
  readonly maxPoolCapWei?: string;
  readonly pass: boolean;
}

export interface VerifyV2Evidence {
  readonly generatedAt: string;
  readonly chainId: number;
  readonly contracts: {
    readonly sponsorV2: Address;
    readonly forwarder: Address;
    readonly sessionCounter: Address;
    readonly counter: Address;
    readonly quotaManager: Address;
  };
  readonly policy: {
    readonly maxGasPerCall: string;
    readonly cooldownSeconds: string;
    readonly maxFeePerGas: string;
    readonly allowValue: boolean;
    readonly poolCapWei: string;
    readonly maxPoolCapWei: string;
  };
  readonly sessionKey: Address;
  readonly setup: { readonly actions: readonly SetupAction[] };
  readonly snapshots: {
    readonly initial: V2Snapshot;
    readonly afterSetup: V2Snapshot;
    readonly afterSponsored: V2Snapshot;
    readonly final: V2Snapshot;
  };
  readonly sponsored: {
    readonly control: ControlEvidence;
    readonly sessionOk: SessionOkEvidence;
  };
  readonly cases: readonly BoundaryCaseResult[];
  readonly invariants: { readonly boundariesMovedNoQuota: boolean };
  readonly summary: string;
}

export function extractQuotas(snap: V2Snapshot): Record<string, QuotaSnapshot> {
  const out: Record<string, QuotaSnapshot> = { sessionKey: snap.sessionKey.quota };
  for (const a of snap.accounts) {
    if (a.quota) out[a.role] = a.quota;
  }
  return out;
}

export function shapeVerifyV2Evidence(input: Omit<VerifyV2Evidence, 'invariants' | 'summary'>): {
  readonly evidence: VerifyV2Evidence;
  readonly allPassed: boolean;
} {
  const boundariesMovedNoQuota = quotasUnchanged(
    extractQuotas(input.snapshots.afterSponsored),
    extractQuotas(input.snapshots.final),
  );
  const sponsoredPassed = (input.sponsored.control.pass ? 1 : 0) + (input.sponsored.sessionOk.pass ? 1 : 0);
  const casesPassed = input.cases.filter((c) => c.pass).length;
  const allPassed = sponsoredPassed === 2 && casesPassed === input.cases.length && boundariesMovedNoQuota;
  const summary =
    `${sponsoredPassed}/2 sponsored + ${casesPassed}/${input.cases.length} boundary cases behaved as expected; ` +
    `boundaries moved no quota: ${boundariesMovedNoQuota ? 'yes' : 'no'}`;
  return {
    evidence: {
      ...input,
      invariants: { boundariesMovedNoQuota },
      summary,
    },
    allPassed,
  };
}
