// pnpm gasless verify-v2 [--dry-run] [--yes]
//
// End-to-end verification of QuotaGuardSponsorV2, SessionForwarder and SessionCounter on Pharos Atlantic.
// With --dry-run it runs reads and eth_call simulations only: no wallet client is created, no raw
// transaction is signed, nothing is broadcast and evidence/verify-v2.json is not touched.
import { decodeFunctionResult, encodeFunctionData, formatGwei, numberToHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { accountState, ensureFunded } from '../lib/accounts.ts';
import { attribute } from '../lib/attribution.ts';
import { sponsorAbi } from '../lib/abi.ts';
import { ATLANTIC_CHAIN_ID, hasRole, roleAddress, roleKey, txUrl, type Role, type SignerKey } from '../lib/config.ts';
import { confirmTransfer } from '../lib/confirm.ts';
import { directWillPay, quotaOf, replayReason, type AccountSnapshot, type QuotaSnapshot } from '../lib/evidence.ts';
import { client, rpc } from '../lib/rpc.ts';
import { phrs, preflight, sendNormal, sendSponsored, vaultState, type VaultState } from '../lib/send.ts';
import { willPayCalldata, type PaymentContext } from '../lib/sponsorship.ts';
import { ownerKeyFor, requireDeployment, writeJson, type Deployment } from '../lib/store.ts';
import {
  checkCall,
  decodeV2Events,
  executeCall,
  explainV2Revert,
  forwarderAbi,
  grantDigest,
  issueVoucherV2,
  quotaGuardV2Abi,
  sessionCheckName,
  sessionCounterAbi,
  signGrant,
  type Grant,
} from '../lib/v2.ts';
import {
  buildBoundaryCaseTable,
  buildBoundaryGrants,
  CONTROL_GAS_LIMIT,
  counterPingCall,
  evaluateControlChecks,
  evaluateSessionOkChecks,
  isFreshQuota,
  planAccountQuota,
  requireV2Deployment,
  serializeGrant,
  SESSION_BOUNDARY_FLOAT,
  SESSION_GAS_LIMIT,
  sessionPingCall,
  shapeVerifyV2Evidence,
  V2_ACCOUNT_FLOAT,
  V2_MAX_FEE,
  VERIFY_V2_EVIDENCE,
  VOUCHER_TTL_SECONDS,
  WRONG_CHAIN_ID,
  type BoundaryCaseMeta,
  type BoundaryCaseResult,
  type ControlEvidence,
  type ManagerOnChain,
  type QuotaPlan,
  type SessionOkEvidence,
  type SetupAction,
  type V2Deployment,
  type V2Snapshot,
} from '../lib/verifyV2.ts';

const SIMULATION_GAS = 2_000_000n;
const SIMULATION_BALANCE = 10n ** 18n;
const DIRECT_ACTIVATE_GAS = 200_000n;
const ROLES_TRACKED: readonly Role[] = ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C'];

export interface VerifyV2Options {
  readonly dryRun: boolean;
  readonly yes: boolean;
}

interface OnChainV2State {
  readonly blockNumber: bigint;
  readonly blockTimestamp: bigint;
  readonly vault: VaultState;
  readonly policy: {
    readonly maxGasPerCall: bigint;
    readonly cooldownSeconds: bigint;
    readonly maxFeePerGas: bigint;
    readonly allowValue: boolean;
  };
  readonly poolCapWei: bigint;
  readonly maxPoolCapWei: bigint;
  readonly totalAllocatedWei: bigint;
  readonly totalReservedWei: bigint;
  readonly manager: ManagerOnChain;
  readonly quotaA: QuotaSnapshot;
  readonly quotaB: QuotaSnapshot;
  readonly quotaC: QuotaSnapshot;
}

interface PreparedSessionCase {
  readonly grant: Grant;
  readonly signature: Hex;
  readonly inner: Hex;
  readonly ctx: PaymentContext;
  readonly reserveWei: bigint;
}

interface PreparedCases {
  readonly controlData: Hex;
  readonly controlVoucher: Hex;
  readonly sessionValid: {
    readonly grant: Grant;
    readonly signature: Hex;
    readonly digest: Hex;
    readonly inner: Hex;
    readonly callData: Hex;
    readonly voucher: Hex;
  };
  readonly sessionBoundaries: Readonly<Record<'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7', PreparedSessionCase>>;
  readonly voucherBoundaries: Readonly<Record<'V1' | 'V2' | 'V3', PaymentContext>>;
  readonly quotaNoQuotaCtx: PaymentContext;
}

async function readOnChainV2State(v2: V2Deployment): Promise<OnChainV2State> {
  const c = client();
  const [
    latestBlock,
    vault,
    policyRaw,
    poolCapWei,
    maxPoolCapWei,
    totalAllocatedWei,
    totalReservedWei,
    managerRaw,
    managerAllocatedWei,
    quotaA,
    quotaB,
    quotaC,
  ] = await Promise.all([
    c.getBlock({ blockTag: 'latest' }),
    vaultState(v2.sponsor),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'policy' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'poolCapWei' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'maxPoolCap' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'totalAllocatedWei' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'totalReservedWei' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'manager' }),
    c.readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'managerAllocatedWei' }),
    quotaOf(v2.sponsor, roleAddress('ACCOUNT_A')),
    quotaOf(v2.sponsor, roleAddress('ACCOUNT_B')),
    quotaOf(v2.sponsor, roleAddress('ACCOUNT_C')),
  ]);
  return {
    blockNumber: latestBlock.number,
    blockTimestamp: latestBlock.timestamp,
    vault,
    policy: {
      maxGasPerCall: policyRaw[0],
      cooldownSeconds: policyRaw[1],
      maxFeePerGas: policyRaw[2],
      allowValue: policyRaw[3],
    },
    poolCapWei,
    maxPoolCapWei,
    totalAllocatedWei,
    totalReservedWei,
    manager: {
      account: managerRaw[0],
      txLimit: managerRaw[1],
      budgetWei: managerRaw[2],
      subCapWei: managerRaw[3],
      allocatedWei: managerAllocatedWei,
    },
    quotaA,
    quotaB,
    quotaC,
  };
}

function assertVaultReady(v2: V2Deployment, vault: VaultState): void {
  if (vault.maxGasPriceWei === 0n || vault.shortfallWei > 0n) {
    throw new Error(
      `v2 vault ${v2.sponsor} is below the water level ` +
        `(locked ${phrs(vault.lockedWei)}, water level ${phrs(vault.waterLevelWei)}, ` +
        `shortfall ${phrs(vault.shortfallWei)}): fund it first with pnpm gasless v2-vault --fund <PHRS> --yes`,
    );
  }
  if (vault.pendingWithdrawalWei > 0n) {
    throw new Error(`v2 vault ${v2.sponsor} has a pending withdrawal of ${phrs(vault.pendingWithdrawalWei)}`);
  }
  if (V2_MAX_FEE > vault.maxGasPriceWei) {
    throw new Error(
      `v2 vault maxGasPrice (${formatGwei(vault.maxGasPriceWei)} gwei) is below ${formatGwei(V2_MAX_FEE)} gwei`,
    );
  }
}

async function simulateWillPayV2(
  sponsor: Address,
  ctx: PaymentContext,
): Promise<{ readonly accepted: boolean; readonly detail: string }> {
  const call = {
    from: ctx.sender,
    to: sponsor,
    data: willPayCalldata(ctx),
    gas: numberToHex(SIMULATION_GAS),
    gasPrice: numberToHex(ctx.maxFeePerGas > 0n ? ctx.maxFeePerGas : 1n),
  };
  try {
    const data = await rpc<Hex>('eth_call', [
      call,
      'latest',
      { [ctx.sender]: { balance: numberToHex(SIMULATION_BALANCE) } },
    ]);
    const willing = decodeFunctionResult({ abi: sponsorAbi, functionName: 'willPay', data });
    return { accepted: willing === true, detail: willing ? 'None (accepted)' : 'returned false' };
  } catch (err) {
    return { accepted: false, detail: explainV2Revert(err) };
  }
}

async function readForwarderCheck(
  forwarder: Address,
  grant: Grant,
  signature: Hex,
  sessionKey: Address,
  inner: Hex,
  reserveWei: bigint,
  blockTag: 'latest' | Hex = 'latest',
): Promise<string> {
  const data = checkCall(grant, signature, sessionKey, inner, reserveWei);
  const raw = await rpc<Hex>('eth_call', [{ to: forwarder, data }, blockTag]);
  const code = decodeFunctionResult({ abi: forwarderAbi, functionName: 'check', data: raw });
  return sessionCheckName(Number(code));
}

async function simulateEthCall(
  from: Address,
  to: Address,
  data: Hex,
  opts?: { readonly gas?: bigint; readonly gasPrice?: bigint; readonly fundBalance?: boolean },
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const call: Record<string, Hex> = {
    from,
    to,
    data,
    gas: numberToHex(opts?.gas ?? SIMULATION_GAS),
  };
  if (opts?.gasPrice !== undefined) call.gasPrice = numberToHex(opts.gasPrice);
  const params: unknown[] = [call, 'latest'];
  if (opts?.fundBalance) params.push({ [from]: { balance: numberToHex(SIMULATION_BALANCE) } });
  try {
    await rpc<Hex>('eth_call', params);
    return { ok: true, detail: 'succeeded' };
  } catch (err) {
    return { ok: false, detail: explainV2Revert(err) };
  }
}

async function readPings(sessionCounter: Address, who: Address): Promise<bigint> {
  return client().readContract({
    address: sessionCounter,
    abi: sessionCounterAbi,
    functionName: 'pings',
    args: [who],
  });
}

async function snapshotV2(v2: V2Deployment, sessionKeyAddress: Address): Promise<V2Snapshot> {
  const block = await client().getBlockNumber();
  const accounts: AccountSnapshot[] = [];
  for (const role of ROLES_TRACKED) {
    const address = roleAddress(role);
    const [s, q] = await Promise.all([accountState(address), quotaOf(v2.sponsor, address)]);
    accounts.push({
      role,
      address,
      exists: s.exists,
      nonce: s.nonce.toString(),
      balanceWei: s.balanceWei.toString(),
      quota: q,
    });
  }
  const [skState, skQuota, pingsA, pingsSk, v] = await Promise.all([
    accountState(sessionKeyAddress),
    quotaOf(v2.sponsor, sessionKeyAddress),
    readPings(v2.sessionCounter, roleAddress('ACCOUNT_A')),
    readPings(v2.sessionCounter, sessionKeyAddress),
    vaultState(v2.sponsor),
  ]);
  return {
    block: block.toString(),
    accounts,
    sessionKey: {
      address: sessionKeyAddress,
      exists: skState.exists,
      nonce: skState.nonce.toString(),
      balanceWei: skState.balanceWei.toString(),
      quota: skQuota,
    },
    sessionCounterPings: {
      ACCOUNT_A: pingsA.toString(),
      sessionKey: pingsSk.toString(),
    },
    vault: {
      payer: v.payer,
      lockedWei: v.lockedWei.toString(),
      maxGasPriceWei: v.maxGasPriceWei.toString(),
      waterLevelWei: v.waterLevelWei.toString(),
      shortfallWei: v.shortfallWei.toString(),
      pendingWithdrawalWei: v.pendingWithdrawalWei.toString(),
    },
  };
}

/** Signs grants (A) and v2 vouchers (ISSUER) off chain; builds no signed transactions. */
async function prepareCases(
  d: Deployment,
  v2: V2Deployment,
  sessionKeyAddress: Address,
  nowSec: bigint,
): Promise<PreparedCases> {
  const keyA = roleKey('ACCOUNT_A');
  const issuer = roleKey('ISSUER');
  const addrB = roleAddress('ACCOUNT_B');
  const addrC = roleAddress('ACCOUNT_C');
  const baseNonce = nowSec * 1_000n;
  let voucherSeq = 0n;
  const nextVoucherNonce = (): bigint => nowSec * 10_000n + ++voucherSeq;
  const voucherExpiry = nowSec + VOUCHER_TTL_SECONDS;

  const voucher = (sender: Address, target: Address, data: Hex, gasLimit: bigint, maxFeePerGas: bigint): Promise<Hex> =>
    issueVoucherV2(
      { sender, target, data, gasLimit, maxFeePerGas, nonce: nextVoucherNonce(), expiry: voucherExpiry },
      v2.sponsor,
      ATLANTIC_CHAIN_ID,
      issuer.privateKey,
    );

  const sessionReserve = SESSION_GAS_LIMIT * V2_MAX_FEE;
  const grants = buildBoundaryGrants({
    account: keyA.address,
    sessionKey: sessionKeyAddress,
    sessionCounter: v2.sessionCounter,
    counter: d.counter,
    nowSec,
    baseNonce,
    maxFeeWei: sessionReserve,
  });

  const [sigValid, sigExpired, sigSelector, sigTarget, sigRevoked, sigWrongChain, sigWrongForwarder] =
    await Promise.all([
      signGrant(grants.valid, v2.forwarder, ATLANTIC_CHAIN_ID, keyA.privateKey),
      signGrant(grants.expired, v2.forwarder, ATLANTIC_CHAIN_ID, keyA.privateKey),
      signGrant(grants.selectorNotInGrant, v2.forwarder, ATLANTIC_CHAIN_ID, keyA.privateKey),
      signGrant(grants.targetNotInGrant, v2.forwarder, ATLANTIC_CHAIN_ID, keyA.privateKey),
      signGrant(grants.revoked, v2.forwarder, ATLANTIC_CHAIN_ID, keyA.privateKey),
      signGrant(grants.wrongChain, v2.forwarder, WRONG_CHAIN_ID, keyA.privateKey),
      signGrant(grants.wrongForwarder, v2.sponsor, ATLANTIC_CHAIN_ID, keyA.privateKey),
    ]);

  const innerPing = sessionPingCall(1n);
  const controlData = counterPingCall(1n);
  const validCallData = executeCall(grants.valid, sigValid, innerPing);

  const buildSessionCase = async (grant: Grant, signature: Hex): Promise<PreparedSessionCase> => {
    const callData = executeCall(grant, signature, innerPing);
    const payerData = await voucher(sessionKeyAddress, v2.forwarder, callData, SESSION_GAS_LIMIT, V2_MAX_FEE);
    const ctx: PaymentContext = {
      chainId: BigInt(ATLANTIC_CHAIN_ID),
      sender: sessionKeyAddress,
      nonce: 0n,
      gasLimit: SESSION_GAS_LIMIT,
      maxFeePerGas: V2_MAX_FEE,
      maxPriorityFeePerGas: 0n,
      calls: [{ to: v2.forwarder, value: 0n, data: callData }],
      payerData,
    };
    return { grant, signature, inner: innerPing, ctx, reserveWei: sessionReserve };
  };

  const [controlVoucher, sessionValidVoucher, s1, s2, s3, s4, s5, s6, s7, v1Voucher, v2Voucher, v3Voucher, q1Voucher] =
    await Promise.all([
      voucher(addrB, d.counter, controlData, CONTROL_GAS_LIMIT, V2_MAX_FEE),
      voucher(sessionKeyAddress, v2.forwarder, validCallData, SESSION_GAS_LIMIT, V2_MAX_FEE),
      buildSessionCase(grants.expired, sigExpired),
      buildSessionCase(grants.selectorNotInGrant, sigSelector),
      buildSessionCase(grants.targetNotInGrant, sigTarget),
      buildSessionCase(grants.revoked, sigRevoked),
      buildSessionCase(grants.valid, sigValid),
      buildSessionCase(grants.wrongChain, sigWrongChain),
      buildSessionCase(grants.wrongForwarder, sigWrongForwarder),
      voucher(addrB, d.counter, counterPingCall(1n), CONTROL_GAS_LIMIT, V2_MAX_FEE),
      voucher(addrB, d.counter, counterPingCall(1n), 100_000n, V2_MAX_FEE),
      voucher(addrB, d.counter, counterPingCall(1n), CONTROL_GAS_LIMIT, V2_MAX_FEE),
      voucher(addrC, d.counter, controlData, CONTROL_GAS_LIMIT, V2_MAX_FEE),
    ]);

  const directCtx = (
    sender: Address,
    data: Hex,
    gasLimit: bigint,
    maxFeePerGas: bigint,
    payerData: Hex,
  ): PaymentContext => ({
    chainId: BigInt(ATLANTIC_CHAIN_ID),
    sender,
    nonce: 0n,
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas: 0n,
    calls: [{ to: d.counter, value: 0n, data }],
    payerData,
  });

  return {
    controlData,
    controlVoucher,
    sessionValid: {
      grant: grants.valid,
      signature: sigValid,
      digest: grantDigest(grants.valid, v2.forwarder, ATLANTIC_CHAIN_ID),
      inner: innerPing,
      callData: validCallData,
      voucher: sessionValidVoucher,
    },
    sessionBoundaries: { S1: s1, S2: s2, S3: s3, S4: s4, S5: s5, S6: s6, S7: s7 },
    voucherBoundaries: {
      V1: directCtx(addrB, counterPingCall(2n), CONTROL_GAS_LIMIT, V2_MAX_FEE, v1Voucher),
      V2: directCtx(addrB, counterPingCall(1n), CONTROL_GAS_LIMIT, V2_MAX_FEE, v2Voucher),
      V3: directCtx(addrB, counterPingCall(1n), CONTROL_GAS_LIMIT, 2n * V2_MAX_FEE, v3Voucher),
    },
    quotaNoQuotaCtx: directCtx(addrC, controlData, CONTROL_GAS_LIMIT, V2_MAX_FEE, q1Voucher),
  };
}

function planSetupQuotas(state: OnChainV2State): { readonly planB: QuotaPlan; readonly planA: QuotaPlan } {
  const hasManagerKey = hasRole('QUOTA_MANAGER') && roleAddress('QUOTA_MANAGER') === state.manager.account;
  const planB = planAccountQuota({
    label: 'ACCOUNT_B',
    current: state.quotaB,
    neededTxs: 1,
    neededBudgetWei: CONTROL_GAS_LIMIT * V2_MAX_FEE,
    manager: state.manager,
    hasManagerKey,
    poolCapWei: state.poolCapWei,
    totalAllocatedWei: state.totalAllocatedWei,
  });
  let runningAllocated = state.totalAllocatedWei;
  let runningManagerAllocated = state.manager.allocatedWei;
  if (planB.action === 'activate') {
    runningAllocated += planB.budgetWei;
    runningManagerAllocated += planB.budgetWei;
  } else if (planB.action === 'setAccount') {
    runningAllocated = runningAllocated - BigInt(state.quotaB.budgetWei) + planB.budgetWei;
  }
  const planA = planAccountQuota({
    label: 'ACCOUNT_A',
    current: state.quotaA,
    neededTxs: 1,
    neededBudgetWei: SESSION_GAS_LIMIT * V2_MAX_FEE,
    manager: { ...state.manager, allocatedWei: runningManagerAllocated },
    hasManagerKey,
    poolCapWei: state.poolCapWei,
    totalAllocatedWei: runningAllocated,
  });
  return { planB, planA };
}

function cooldownRemainingSeconds(q: QuotaSnapshot, nowSec: bigint, cooldownSec: bigint): bigint {
  if (q.lastSponsoredAt === 0) return 0n;
  const readyAt = BigInt(q.lastSponsoredAt) + cooldownSec;
  return readyAt > nowSec ? readyAt - nowSec : 0n;
}

async function runDryRun(
  d: Deployment,
  v2: V2Deployment,
  state: OnChainV2State,
  plans: { readonly planB: QuotaPlan; readonly planA: QuotaPlan },
  sessionKeyAddress: Address,
  prepared: PreparedCases,
): Promise<void> {
  const addrA = roleAddress('ACCOUNT_A');
  const addrB = roleAddress('ACCOUNT_B');
  const addrC = roleAddress('ACCOUNT_C');
  const table = buildBoundaryCaseTable();
  let failures = 0;

  console.log(`DRY RUN: verify-v2 (read-only eth_call / simulation; no transactions signed or broadcast)`);
  console.log(`  QuotaGuardSponsorV2  ${v2.sponsor}`);
  console.log(`  SessionForwarder     ${v2.forwarder}`);
  console.log(`  SessionCounter       ${v2.sessionCounter}`);
  console.log(`  GaslessCounter       ${d.counter}`);
  console.log(`  Session key (fresh)  ${sessionKeyAddress} (in-memory only)`);
  console.log(
    `  Vault                locked ${phrs(state.vault.lockedWei)}, water level ${phrs(state.vault.waterLevelWei)}, ` +
      `headroom ${phrs(state.vault.lockedWei - state.vault.waterLevelWei)}, poolCap ${phrs(state.poolCapWei)}, maxPoolCap ${phrs(state.maxPoolCapWei)}`,
  );

  for (const [label, q] of [
    ['ACCOUNT_A', state.quotaA],
    ['ACCOUNT_B', state.quotaB],
  ] as const) {
    const rem = cooldownRemainingSeconds(q, state.blockTimestamp, state.policy.cooldownSeconds);
    if (rem > 0n) console.log(`  Note: ${label} cooldown active for ~${rem}s`);
  }

  console.log('');
  console.log('Planned setup (all txs at maxFeePerGas = 1 gwei):');
  const fundingRoles: Role[] = ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C', 'QUOTA_MANAGER'];
  if (plans.planA.action === 'setAccount' || plans.planB.action === 'setAccount') fundingRoles.push('SPONSOR_OWNER');
  for (const role of fundingRoles) {
    const s = await accountState(roleAddress(role));
    if (!s.exists || s.balanceWei < V2_ACCOUNT_FLOAT) {
      console.log(`  [tx] FUNDER -> ${role} (${s.address}): top up by ${phrs(V2_ACCOUNT_FLOAT - s.balanceWei)}`);
    } else {
      console.log(`  [ok] ${role} (${s.address}): balance ${phrs(s.balanceWei)} >= ${phrs(V2_ACCOUNT_FLOAT)}`);
    }
  }
  for (const [label, plan] of [
    ['ACCOUNT_B', plans.planB],
    ['ACCOUNT_A', plans.planA],
  ] as const) {
    console.log(`  [${plan.action === 'none' ? 'ok' : 'tx'}] ${label} v2 quota: ${plan.action} (${plan.reason})`);
  }
  console.log(`  [tx] FUNDER -> sessionKey (${sessionKeyAddress}): 1 wei activation (before SESSION_OK)`);
  console.log(
    `  [tx] FUNDER -> sessionKey (${sessionKeyAddress}): ${phrs(SESSION_BOUNDARY_FLOAT)} gas float (after SESSION_OK, for S1..S7)`,
  );

  console.log('');
  console.log('Sponsored 0x53 cases (simulated via eth_call):');
  const controlCtx: PaymentContext = {
    chainId: BigInt(ATLANTIC_CHAIN_ID),
    sender: addrB,
    nonce: 0n,
    gasLimit: CONTROL_GAS_LIMIT,
    maxFeePerGas: V2_MAX_FEE,
    maxPriorityFeePerGas: 0n,
    calls: [{ to: d.counter, value: 0n, data: prepared.controlData }],
    payerData: prepared.controlVoucher,
  };
  const [controlWillPay, controlBody, controlGas] = await Promise.all([
    simulateWillPayV2(v2.sponsor, controlCtx),
    simulateEthCall(addrB, d.counter, prepared.controlData, {
      gas: CONTROL_GAS_LIMIT,
      gasPrice: V2_MAX_FEE,
      fundBalance: true,
    }),
    client()
      .estimateGas({ account: addrB, to: d.counter, data: prepared.controlData })
      .catch(() => 0n),
  ]);
  const controlOk =
    controlBody.ok &&
    (controlWillPay.accepted || (plans.planB.action !== 'none' && controlWillPay.detail === 'Denied(NoQuota)'));
  if (!controlOk) failures++;
  console.log(
    `  CONTROL     ${controlOk ? 'PASS' : 'FAIL'}  0x53 B -> GaslessCounter.ping(1) (gasLimit ${CONTROL_GAS_LIMIT}, body est ${controlGas}): ` +
      `body=${controlBody.detail}, willPay=${controlWillPay.detail}` +
      `${plans.planB.action !== 'none' && controlWillPay.detail === 'Denied(NoQuota)' ? ' (expected until setup grants B quota)' : ''}`,
  );

  const sessionCtx: PaymentContext = {
    chainId: BigInt(ATLANTIC_CHAIN_ID),
    sender: sessionKeyAddress,
    nonce: 0n,
    gasLimit: SESSION_GAS_LIMIT,
    maxFeePerGas: V2_MAX_FEE,
    maxPriorityFeePerGas: 0n,
    calls: [{ to: v2.forwarder, value: 0n, data: prepared.sessionValid.callData }],
    payerData: prepared.sessionValid.voucher,
  };
  const [sessionCheck, sessionBody, sessionWillPay, sessionGas] = await Promise.all([
    readForwarderCheck(
      v2.forwarder,
      prepared.sessionValid.grant,
      prepared.sessionValid.signature,
      sessionKeyAddress,
      prepared.sessionValid.inner,
      SESSION_GAS_LIMIT * V2_MAX_FEE,
    ),
    simulateEthCall(sessionKeyAddress, v2.forwarder, prepared.sessionValid.callData, {
      gas: SESSION_GAS_LIMIT,
      gasPrice: V2_MAX_FEE,
      fundBalance: true,
    }),
    simulateWillPayV2(v2.sponsor, sessionCtx),
    client()
      .estimateGas({ account: sessionKeyAddress, to: v2.forwarder, data: prepared.sessionValid.callData })
      .catch(() => 0n),
  ]);
  const sessionOk =
    sessionCheck === 'Ok' &&
    sessionBody.ok &&
    (sessionWillPay.accepted || (plans.planA.action !== 'none' && sessionWillPay.detail === 'Denied(NoQuota)'));
  if (!sessionOk) failures++;
  console.log(
    `  SESSION_OK  ${sessionOk ? 'PASS' : 'FAIL'}  0x53 sessionKey -> SessionForwarder.execute -> SessionCounter.ping(1) (gasLimit ${SESSION_GAS_LIMIT}, body est ${sessionGas}): ` +
      `forwarder.check=${sessionCheck}, body=${sessionBody.detail}, willPay=${sessionWillPay.detail}` +
      `${plans.planA.action !== 'none' && sessionWillPay.detail === 'Denied(NoQuota)' ? ' (expected until setup grants A quota)' : ''}`,
  );

  console.log('');
  console.log('Boundary cases (simulated via eth_call):');
  for (const meta of table) {
    if (meta.id === 'S1' || meta.id === 'S2' || meta.id === 'S3' || meta.id === 'S6' || meta.id === 'S7') {
      const sc = prepared.sessionBoundaries[meta.id];
      const [wp, fc] = await Promise.all([
        simulateWillPayV2(v2.sponsor, sc.ctx),
        readForwarderCheck(v2.forwarder, sc.grant, sc.signature, sessionKeyAddress, sc.inner, sc.reserveWei),
      ]);
      const ok = !wp.accepted && wp.detail === meta.expected && fc === meta.expectedForwarderCheck;
      if (!ok) failures++;
      console.log(
        `  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: willPay=${wp.detail}, forwarder.check=${fc}`,
      );
    } else if (meta.id === 'S4') {
      const sc = prepared.sessionBoundaries.S4;
      const revokeData = encodeFunctionData({ abi: forwarderAbi, functionName: 'revoke', args: [sc.grant.nonce] });
      const [revokeSim, preCheck] = await Promise.all([
        simulateEthCall(addrA, v2.forwarder, revokeData, { gasPrice: V2_MAX_FEE, fundBalance: true }),
        readForwarderCheck(v2.forwarder, sc.grant, sc.signature, sessionKeyAddress, sc.inner, sc.reserveWei),
      ]);
      const ok = revokeSim.ok && preCheck === 'Ok';
      if (!ok) failures++;
      console.log(
        `  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: eth_call revoke=${revokeSim.detail}, pre-revoke check=${preCheck} -> post-revoke expected ${meta.expected} / ${meta.expectedForwarderCheck}`,
      );
    } else if (meta.id === 'S5') {
      const sc = prepared.sessionBoundaries.S5;
      const preCheck = await readForwarderCheck(
        v2.forwarder,
        sc.grant,
        sc.signature,
        sessionKeyAddress,
        sc.inner,
        sc.reserveWei,
      );
      const ok = preCheck === 'Ok';
      if (!ok) failures++;
      console.log(
        `  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: pre-SESSION_OK check=${preCheck} (maxTxs=${sc.grant.maxTxs}) -> post-SESSION_OK expected ${meta.expected} / ${meta.expectedForwarderCheck}`,
      );
    } else if (meta.id === 'V1' || meta.id === 'V2' || meta.id === 'V3') {
      const wp = await simulateWillPayV2(v2.sponsor, prepared.voucherBoundaries[meta.id]);
      const ok = !wp.accepted && wp.detail === meta.expected;
      if (!ok) failures++;
      console.log(`  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: willPay=${wp.detail}`);
    } else if (meta.id === 'Q1') {
      const wp = await simulateWillPayV2(v2.sponsor, prepared.quotaNoQuotaCtx);
      const ok = !wp.accepted && wp.detail === meta.expected;
      if (!ok) failures++;
      console.log(`  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: willPay=${wp.detail} (C=${addrC})`);
    } else if (meta.id === 'Q2') {
      const activateData = encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'activate', args: [addrA] });
      const sim = await simulateEthCall(v2.quotaManager, v2.sponsor, activateData, {
        gas: SIMULATION_GAS,
        gasPrice: V2_MAX_FEE,
        fundBalance: true,
      });
      const alreadyHasQuota = !isFreshQuota(state.quotaA);
      const ok = alreadyHasQuota ? !sim.ok && sim.detail === 'AccountNotNew' : sim.ok;
      if (!ok) failures++;
      console.log(
        `  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: ` +
          (alreadyHasQuota
            ? `eth_call activate(A)=${sim.detail}`
            : `pre-setup eth_call activate(A)=${sim.detail} -> post-setup expected AccountNotNew`),
      );
    } else if (meta.id === 'Q3') {
      const requested = state.maxPoolCapWei + 1n;
      const setPoolCapData = encodeFunctionData({
        abi: quotaGuardV2Abi,
        functionName: 'setPoolCap',
        args: [requested],
      });
      const sim = await simulateEthCall(d.owner, v2.sponsor, setPoolCapData, {
        gasPrice: V2_MAX_FEE,
        fundBalance: true,
      });
      const expectedExact = `PoolCapAboveHeadroom(${requested}, ${state.maxPoolCapWei})`;
      const ok = !sim.ok && sim.detail === expectedExact;
      if (!ok) failures++;
      console.log(`  ${meta.id.padEnd(10)}  ${ok ? 'PASS' : 'FAIL'}  ${meta.title}: eth_call=${sim.detail}`);
    }
  }

  console.log('');
  console.log(
    `Dry run complete (${failures === 0 ? 'all simulations matched' : `${failures} check(s) failed`}). ` +
      `Nothing was signed for broadcast, nothing was sent, and ${VERIFY_V2_EVIDENCE} was not written.`,
  );
  if (failures > 0) process.exitCode = 1;
}

async function applyQuotaPlan(
  d: Deployment,
  v2: V2Deployment,
  role: 'ACCOUNT_A' | 'ACCOUNT_B',
  plan: QuotaPlan,
  actions: SetupAction[],
): Promise<void> {
  if (plan.action === 'none') {
    actions.push({ label: `quota_${role}`, detail: plan.reason });
    return;
  }
  const target = roleAddress(role);
  if (plan.action === 'activate') {
    const managerKey = roleKey('QUOTA_MANAGER');
    const data = encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'activate', args: [target] });
    const { hash, receipt } = await sendNormal(managerKey, { to: v2.sponsor, data, maxFeePerGas: V2_MAX_FEE });
    if (receipt.status !== 'success') throw new Error(`activate(${role}) reverted: ${hash}`);
    actions.push({ label: `activate_${role}`, hash, explorer: txUrl(hash), detail: plan.reason });
    console.log(`  setup activate(${role})  ${txUrl(hash)}`);
    return;
  }
  const owner = ownerKeyFor(d);
  const data = encodeFunctionData({
    abi: quotaGuardV2Abi,
    functionName: 'setAccount',
    args: [target, plan.txLimit, plan.budgetWei],
  });
  const { hash, receipt } = await sendNormal(owner, { to: v2.sponsor, data, maxFeePerGas: V2_MAX_FEE });
  if (receipt.status !== 'success') throw new Error(`setAccount(${role}) reverted: ${hash}`);
  actions.push({ label: `setAccount_${role}`, hash, explorer: txUrl(hash), detail: plan.reason });
  console.log(`  setup setAccount(${role})  ${txUrl(hash)}`);
}

async function runDirectBoundary(
  meta: BoundaryCaseMeta,
  caller: SignerKey,
  sponsor: Address,
  ctx: PaymentContext,
  opts?: {
    readonly forwarder?: Address;
    readonly grant?: Grant;
    readonly signature?: Hex;
    readonly inner?: Hex;
    readonly reserveWei?: bigint;
    readonly setupTx?: {
      readonly label: string;
      readonly hash: Hex;
      readonly explorer: string;
      readonly block: string;
    };
  },
): Promise<BoundaryCaseResult> {
  const call = await directWillPay(caller, sponsor, ctx, { maxFeePerGas: V2_MAX_FEE, explain: explainV2Revert });
  let forwarderCheck: string | undefined;
  if (opts?.forwarder && opts.grant && opts.signature && opts.inner && opts.reserveWei !== undefined) {
    const parentBlock = numberToHex(BigInt(call.block) - 1n);
    forwarderCheck = await readForwarderCheck(
      opts.forwarder,
      opts.grant,
      opts.signature,
      caller.address,
      opts.inner,
      opts.reserveWei,
      parentBlock,
    );
  }
  const pass =
    call.status === 'reverted' &&
    call.observedReason === meta.expected &&
    (meta.expectedForwarderCheck === undefined || forwarderCheck === meta.expectedForwarderCheck);
  const fcNote = forwarderCheck ? ` [forwarder: ${forwarderCheck}]` : '';
  console.log(
    `  ${meta.id.padEnd(4)} ${pass ? 'PASS' : 'FAIL'}  ${meta.title}: ${call.observedReason}${fcNote}  ${txUrl(call.hash)}`,
  );
  return {
    id: meta.id,
    group: meta.group,
    kind: meta.kind,
    title: meta.title,
    caller: caller.address,
    expected: meta.expected,
    expectedForwarderCheck: meta.expectedForwarderCheck,
    observedReason: call.observedReason,
    forwarderCheck,
    hash: call.hash,
    explorer: txUrl(call.hash),
    block: call.block,
    status: call.status,
    gasUsed: call.gasUsed,
    feePaidBySenderWei: call.feePaidBySenderWei,
    setupTx: opts?.setupTx,
    pass,
  };
}

export async function verifyV2Command(opts: VerifyV2Options): Promise<void> {
  const d = requireDeployment();
  const v2 = requireV2Deployment(d);
  const state = await readOnChainV2State(v2);
  assertVaultReady(v2, state.vault);

  if (state.quotaC.txLimit !== 0 || BigInt(state.quotaC.budgetWei) !== 0n) {
    throw new Error(`ACCOUNT_C already has a v2 quota (txLimit=${state.quotaC.txLimit}); Q1 requires C to have none`);
  }

  const plans = planSetupQuotas(state);
  const sessionPrivateKey = generatePrivateKey();
  const sessionKey: SignerKey = {
    address: privateKeyToAddress(sessionPrivateKey),
    privateKey: sessionPrivateKey,
  };

  const prepared = await prepareCases(d, v2, sessionKey.address, state.blockTimestamp);

  if (opts.dryRun) {
    await runDryRun(d, v2, state, plans, sessionKey.address, prepared);
    return;
  }

  for (const [label, q] of [
    ['ACCOUNT_A', state.quotaA],
    ['ACCOUNT_B', state.quotaB],
  ] as const) {
    const rem = cooldownRemainingSeconds(q, state.blockTimestamp, state.policy.cooldownSeconds);
    if (rem > 0n) throw new Error(`${label} cooldown is active on v2 sponsor: wait ${rem}s and retry`);
  }

  const managerKey = roleKey('QUOTA_MANAGER');
  if (managerKey.address !== state.manager.account) {
    throw new Error(
      `QUOTA_MANAGER_PRIVATE_KEY is ${managerKey.address}, not on-chain manager ${state.manager.account}`,
    );
  }

  const summaryLines = [
    `verify-v2 against QuotaGuardSponsorV2 ${v2.sponsor} (SessionForwarder ${v2.forwarder}, SessionCounter ${v2.sessionCounter}):`,
    `  - idempotent setup (A: ${plans.planA.action}, B: ${plans.planB.action}, 1 wei activation for session key ${sessionKey.address})`,
    `  - 2 sponsored 0x53 txs (CONTROL as B, SESSION_OK as fresh session key charging A's quota)`,
    `  - 1 SessionForwarder.revoke(nonce) tx from A + 11 direct boundary willPay txs + 1 reverted activate(A) tx from QUOTA_MANAGER + 1 read-only setPoolCap preflight`,
    `  - every transaction at maxFeePerGas = 1 gwei; writes ${VERIFY_V2_EVIDENCE}`,
  ];
  await confirmTransfer(summaryLines.join('\n'), opts.yes);

  console.log(`Boundary verification of QuotaGuardSponsorV2 ${v2.sponsor}`);
  const initial = await snapshotV2(v2, sessionKey.address);
  const setupActions: SetupAction[] = [];

  console.log('Setup:');
  const rolesToFund: Role[] = ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C', 'QUOTA_MANAGER'];
  if (plans.planA.action === 'setAccount' || plans.planB.action === 'setAccount') rolesToFund.push('SPONSOR_OWNER');
  for (const role of rolesToFund) {
    const { fundingTx } = await ensureFunded(role, V2_ACCOUNT_FLOAT, V2_MAX_FEE);
    if (fundingTx) {
      setupActions.push({
        label: `fund_${role}`,
        hash: fundingTx,
        explorer: txUrl(fundingTx),
        detail: `topped up ${role} to ${phrs(V2_ACCOUNT_FLOAT)}`,
      });
    }
  }
  await applyQuotaPlan(d, v2, 'ACCOUNT_B', plans.planB, setupActions);
  await applyQuotaPlan(d, v2, 'ACCOUNT_A', plans.planA, setupActions);

  const funder = roleKey('FUNDER');
  const activation = await sendNormal(funder, {
    to: sessionKey.address,
    value: 1n,
    gas: 21_000n,
    maxFeePerGas: V2_MAX_FEE,
  });
  if (activation.receipt.status !== 'success') throw new Error(`activating session key failed: ${activation.hash}`);
  setupActions.push({
    label: 'activate_session_key_1wei',
    hash: activation.hash,
    explorer: txUrl(activation.hash),
    detail: `activated fresh session key ${sessionKey.address} with 1 wei`,
  });
  console.log(`  setup sessionKey 1 wei   ${txUrl(activation.hash)}`);

  const afterSetup = await snapshotV2(v2, sessionKey.address);
  const keyA = roleKey('ACCOUNT_A');
  const keyB = roleKey('ACCOUNT_B');
  const keyC = roleKey('ACCOUNT_C');

  // ------------------------------------------------------------------ CONTROL (sponsored 0x53)
  console.log('Sponsored 0x53 transactions:');
  const controlQuotaBefore = await quotaOf(v2.sponsor, keyB.address);
  const controlPreflight = await preflight({
    sender: keyB,
    payer: v2.sponsor,
    to: d.counter,
    data: prepared.controlData,
    payerData: prepared.controlVoucher,
    gasLimit: CONTROL_GAS_LIMIT,
    maxFeePerGas: V2_MAX_FEE,
  });
  const controlVaultCheck =
    controlPreflight.checks.find((ch) => ch.name === 'vault at or above water level')?.detail ?? '';
  const controlSent = await sendSponsored(controlPreflight.fields, keyB);
  const controlAttr = controlSent.broadcast === 'accepted' ? await attribute(controlSent.hash) : undefined;
  const controlQuotaAfter = await quotaOf(v2.sponsor, keyB.address);
  const controlEval = evaluateControlChecks({
    attribution: controlAttr,
    quotaBefore: controlQuotaBefore,
    quotaAfter: controlQuotaAfter,
    expectedReservationWei: CONTROL_GAS_LIMIT * V2_MAX_FEE,
  });
  const controlEvidence: ControlEvidence = {
    id: 'CONTROL',
    title: 'B sends a sponsored 0x53 through QuotaGuardSponsorV2 to GaslessCounter.ping(1)',
    payer: v2.sponsor,
    sender: keyB.address,
    admission: controlSent.broadcast,
    rpcError: controlSent.rpcError,
    hash: controlSent.broadcast === 'accepted' ? controlSent.hash : undefined,
    explorer: controlSent.broadcast === 'accepted' ? txUrl(controlSent.hash) : undefined,
    attribution: controlAttr,
    quotaBefore: controlQuotaBefore,
    quotaAfter: controlQuotaAfter,
    events: controlSent.receipt ? decodeV2Events(controlSent.receipt) : undefined,
    vaultCheck: controlVaultCheck,
    checks: controlEval.checks,
    pass: controlEval.pass,
  };
  console.log(
    `  CONTROL    ${controlEvidence.pass ? 'PASS' : 'FAIL'}  ${controlAttr ? `${controlAttr.status}, paid by ${controlAttr.paidBy}  ${txUrl(controlSent.hash)}` : `rejected: ${controlSent.rpcError}`}`,
  );

  // ------------------------------------------------------------------ SESSION_OK (sponsored 0x53)
  const pingsBefore = {
    main: await readPings(v2.sessionCounter, keyA.address),
    sessionKey: await readPings(v2.sessionCounter, sessionKey.address),
  };
  const mainQuotaBefore = await quotaOf(v2.sponsor, keyA.address);
  const sessionPreflight = await preflight({
    sender: sessionKey,
    payer: v2.sponsor,
    to: v2.forwarder,
    data: prepared.sessionValid.callData,
    payerData: prepared.sessionValid.voucher,
    gasLimit: SESSION_GAS_LIMIT,
    maxFeePerGas: V2_MAX_FEE,
  });
  const sessionVaultCheck =
    sessionPreflight.checks.find((ch) => ch.name === 'vault at or above water level')?.detail ?? '';
  const sessionSent = await sendSponsored(sessionPreflight.fields, sessionKey);
  const sessionAttr = sessionSent.broadcast === 'accepted' ? await attribute(sessionSent.hash) : undefined;
  const pingsAfter = {
    main: await readPings(v2.sessionCounter, keyA.address),
    sessionKey: await readPings(v2.sessionCounter, sessionKey.address),
  };
  const mainQuotaAfter = await quotaOf(v2.sponsor, keyA.address);
  const sessionKeyQuotaAfter = await quotaOf(v2.sponsor, sessionKey.address);
  const sessionEval = evaluateSessionOkChecks({
    attribution: sessionAttr,
    pingsBefore,
    pingsAfter,
    mainQuotaBefore,
    mainQuotaAfter,
    sessionKeyQuotaAfter,
    expectedReservationWei: SESSION_GAS_LIMIT * V2_MAX_FEE,
  });
  const sessionOkEvidence: SessionOkEvidence = {
    id: 'SESSION_OK',
    title:
      'Fresh session key sends a sponsored 0x53 through SessionForwarder; SessionCounter credits A, A quota charged',
    payer: v2.sponsor,
    sender: sessionKey.address,
    quotaHolder: keyA.address,
    grant: serializeGrant(prepared.sessionValid.grant),
    grantDigest: prepared.sessionValid.digest,
    admission: sessionSent.broadcast,
    rpcError: sessionSent.rpcError,
    hash: sessionSent.broadcast === 'accepted' ? sessionSent.hash : undefined,
    explorer: sessionSent.broadcast === 'accepted' ? txUrl(sessionSent.hash) : undefined,
    attribution: sessionAttr,
    sessionCounterPingsBefore: { main: pingsBefore.main.toString(), sessionKey: pingsBefore.sessionKey.toString() },
    sessionCounterPingsAfter: { main: pingsAfter.main.toString(), sessionKey: pingsAfter.sessionKey.toString() },
    mainQuotaBefore,
    mainQuotaAfter,
    sessionKeyQuotaAfter,
    events: sessionSent.receipt ? decodeV2Events(sessionSent.receipt) : undefined,
    vaultCheck: sessionVaultCheck,
    checks: sessionEval.checks,
    pass: sessionEval.pass,
  };
  console.log(
    `  SESSION_OK ${sessionOkEvidence.pass ? 'PASS' : 'FAIL'}  ${sessionAttr ? `${sessionAttr.status}, paid by ${sessionAttr.paidBy}, pings(A) ${pingsBefore.main}->${pingsAfter.main}  ${txUrl(sessionSent.hash)}` : `rejected: ${sessionSent.rpcError}`}`,
  );

  const afterSponsored = await snapshotV2(v2, sessionKey.address);

  // Give the session key a small gas float AFTER SESSION_OK so it can pay for direct boundary calls S1..S7.
  const skTopUp = await sendNormal(funder, {
    to: sessionKey.address,
    value: SESSION_BOUNDARY_FLOAT,
    gas: 21_000n,
    maxFeePerGas: V2_MAX_FEE,
  });
  if (skTopUp.receipt.status !== 'success')
    throw new Error(`funding session key for boundaries failed: ${skTopUp.hash}`);
  setupActions.push({
    label: 'fund_session_key_for_boundaries',
    hash: skTopUp.hash,
    explorer: txUrl(skTopUp.hash),
    detail: `sent ${phrs(SESSION_BOUNDARY_FLOAT)} to session key after SESSION_OK to pay for direct boundary calls S1..S7`,
  });

  // ------------------------------------------------------------------ Boundary cases
  console.log('Boundary cases (direct on-chain calls + block N-1 replay):');
  const results: BoundaryCaseResult[] = [];
  for (const meta of buildBoundaryCaseTable()) {
    if (
      meta.id === 'S1' ||
      meta.id === 'S2' ||
      meta.id === 'S3' ||
      meta.id === 'S4' ||
      meta.id === 'S5' ||
      meta.id === 'S6' ||
      meta.id === 'S7'
    ) {
      const sc = prepared.sessionBoundaries[meta.id];
      let setupTx:
        { readonly label: string; readonly hash: Hex; readonly explorer: string; readonly block: string } | undefined;
      if (meta.id === 'S4') {
        const revokeData = encodeFunctionData({ abi: forwarderAbi, functionName: 'revoke', args: [sc.grant.nonce] });
        const rev = await sendNormal(keyA, { to: v2.forwarder, data: revokeData, maxFeePerGas: V2_MAX_FEE });
        if (rev.receipt.status !== 'success') throw new Error(`forwarder.revoke reverted: ${rev.hash}`);
        setupTx = {
          label: `forwarder.revoke(${sc.grant.nonce})`,
          hash: rev.hash,
          explorer: txUrl(rev.hash),
          block: rev.receipt.blockNumber.toString(),
        };
        console.log(`       revoke(${sc.grant.nonce}) by A  ${txUrl(rev.hash)}`);
      }
      results.push(
        await runDirectBoundary(meta, sessionKey, v2.sponsor, sc.ctx, {
          forwarder: v2.forwarder,
          grant: sc.grant,
          signature: sc.signature,
          inner: sc.inner,
          reserveWei: sc.reserveWei,
          setupTx,
        }),
      );
    } else if (meta.id === 'V1' || meta.id === 'V2' || meta.id === 'V3') {
      results.push(await runDirectBoundary(meta, keyB, v2.sponsor, prepared.voucherBoundaries[meta.id]));
    } else if (meta.id === 'Q1') {
      results.push(await runDirectBoundary(meta, keyC, v2.sponsor, prepared.quotaNoQuotaCtx));
    } else if (meta.id === 'Q2') {
      const activateData = encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'activate', args: [keyA.address] });
      const { hash, receipt } = await sendNormal(managerKey, {
        to: v2.sponsor,
        data: activateData,
        gas: DIRECT_ACTIVATE_GAS,
        maxFeePerGas: V2_MAX_FEE,
      });
      const observedReason =
        receipt.status === 'success'
          ? 'None (accepted)'
          : await replayReason(managerKey.address, v2.sponsor, activateData, receipt, {
              gas: DIRECT_ACTIVATE_GAS,
              explain: explainV2Revert,
            });
      const pass = receipt.status === 'reverted' && observedReason === meta.expected;
      console.log(`  ${meta.id.padEnd(4)} ${pass ? 'PASS' : 'FAIL'}  ${meta.title}: ${observedReason}  ${txUrl(hash)}`);
      results.push({
        id: meta.id,
        group: meta.group,
        kind: meta.kind,
        title: meta.title,
        caller: managerKey.address,
        expected: meta.expected,
        observedReason,
        hash,
        explorer: txUrl(hash),
        block: receipt.blockNumber.toString(),
        status: receipt.status,
        gasUsed: receipt.gasUsed.toString(),
        feePaidBySenderWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
        pass,
      });
    } else if (meta.id === 'Q3') {
      const [blockNow, maxCapNow] = await Promise.all([
        client().getBlockNumber(),
        client().readContract({ address: v2.sponsor, abi: quotaGuardV2Abi, functionName: 'maxPoolCap' }),
      ]);
      const requested = maxCapNow + 1n;
      const setPoolCapData = encodeFunctionData({
        abi: quotaGuardV2Abi,
        functionName: 'setPoolCap',
        args: [requested],
      });
      const sim = await simulateEthCall(d.owner, v2.sponsor, setPoolCapData, {
        gasPrice: V2_MAX_FEE,
        fundBalance: true,
      });
      const expectedExact = `PoolCapAboveHeadroom(${requested}, ${maxCapNow})`;
      const pass = !sim.ok && sim.detail === expectedExact;
      console.log(
        `  ${meta.id.padEnd(4)} ${pass ? 'PASS' : 'FAIL'}  ${meta.title}: ${sim.detail} (preflight eth_call)`,
      );
      results.push({
        id: meta.id,
        group: meta.group,
        kind: meta.kind,
        title: meta.title,
        caller: d.owner,
        expected: expectedExact,
        observedReason: sim.detail,
        block: blockNow.toString(),
        requestedPoolCapWei: requested.toString(),
        maxPoolCapWei: maxCapNow.toString(),
        pass,
      });
    }
  }

  const final = await snapshotV2(v2, sessionKey.address);
  const { evidence, allPassed } = shapeVerifyV2Evidence({
    generatedAt: new Date().toISOString(),
    chainId: ATLANTIC_CHAIN_ID,
    contracts: {
      sponsorV2: v2.sponsor,
      forwarder: v2.forwarder,
      sessionCounter: v2.sessionCounter,
      counter: d.counter,
      quotaManager: v2.quotaManager,
    },
    policy: {
      maxGasPerCall: state.policy.maxGasPerCall.toString(),
      cooldownSeconds: state.policy.cooldownSeconds.toString(),
      maxFeePerGas: state.policy.maxFeePerGas.toString(),
      allowValue: state.policy.allowValue,
      poolCapWei: state.poolCapWei.toString(),
      maxPoolCapWei: state.maxPoolCapWei.toString(),
    },
    sessionKey: sessionKey.address,
    setup: { actions: setupActions },
    snapshots: { initial, afterSetup, afterSponsored, final },
    sponsored: { control: controlEvidence, sessionOk: sessionOkEvidence },
    cases: results,
  });

  writeJson(VERIFY_V2_EVIDENCE, evidence);
  console.log('');
  console.log(`${evidence.summary}. Wrote ${VERIFY_V2_EVIDENCE}`);
  if (!allPassed) process.exitCode = 1;
}
