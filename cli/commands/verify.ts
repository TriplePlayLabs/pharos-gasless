// pnpm gasless verify: boundary verification of the deployed QuotaGuardSponsor, with on-chain evidence.
//
// Each case is a willPay request sent as an ordinary transaction by the account it concerns, so msg.sender
// is that account exactly as when the node calls willPay for its 0x53 transaction. Accepted requests leave a
// Sponsored event and move the quota; rejected ones revert with Denied(reason), read back by replaying the
// call at the parent block. A real 0x53 through the sponsor is attempted too: it is admitted only when the
// sponsor's vault is at or above the water level.
import { encodeFunctionData, parseEther, parseGwei, type Address, type Hex } from 'viem';

import { ensureFunded } from '../lib/accounts.ts';
import { counterAbi } from '../lib/abi.ts';
import { attribute, type Attribution } from '../lib/attribution.ts';
import { ATLANTIC_CHAIN_ID, FAUCET_SPONSOR, roleAddress, roleKey, txUrl, type Role } from '../lib/config.ts';
import { directWillPay, quotaOf, snapshot, type DirectCall, type QuotaSnapshot } from '../lib/evidence.ts';
import { preflight, sendSponsored } from '../lib/send.ts';
import { type PaymentContext } from '../lib/sponsorship.ts';
import { requireDeployment, writeJson, type Deployment } from '../lib/store.ts';
import { voucherFor } from './tx.ts';

export const VERIFY_EVIDENCE = 'evidence/verify.json';
const CASE_GAS_LIMIT = 200_000n;
const CASE_MAX_FEE = parseGwei('1');
const ACCOUNT_FLOAT = parseEther('0.002');

const ping = (n: bigint): Hex => encodeFunctionData({ abi: counterAbi, functionName: 'ping', args: [n] });
const pong = (n: bigint): Hex => encodeFunctionData({ abi: counterAbi, functionName: 'pong', args: [n] });

interface CaseSpec {
  readonly id: string;
  readonly group: 'A: identity and call isolation' | 'B: fee attribution and quota accounting';
  readonly title: string;
  readonly caller: Role;
  readonly expected: string;
  readonly ctx: () => Promise<PaymentContext>;
}

interface CaseResult extends DirectCall {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly caller: Address;
  readonly expected: string;
  readonly pass: boolean;
  readonly explorer: string;
}

/** A willPay context for `sender`, carrying a fresh voucher issued to `voucherHolder`. */
async function contextFor(
  d: Deployment,
  sender: Role,
  over: Partial<Omit<PaymentContext, 'calls'>> & { to?: Address; data?: Hex; value?: bigint; voucherHolder?: Role },
): Promise<PaymentContext> {
  const to = over.to ?? d.counter;
  const data = over.data ?? ping(1n);
  return {
    chainId: BigInt(ATLANTIC_CHAIN_ID),
    sender: over.sender ?? roleAddress(sender),
    nonce: over.nonce ?? 0n,
    gasLimit: over.gasLimit ?? CASE_GAS_LIMIT,
    maxFeePerGas: over.maxFeePerGas ?? CASE_MAX_FEE,
    maxPriorityFeePerGas: over.maxPriorityFeePerGas ?? 0n,
    calls: [{ to, value: over.value ?? 0n, data }],
    payerData: over.payerData ?? (await voucherFor(d.sponsor, over.voucherHolder ?? sender, to, data)),
  };
}

function cases(d: Deployment, replay: { ctx?: PaymentContext }): CaseSpec[] {
  const A = 'A: identity and call isolation' as const;
  const B = 'B: fee attribution and quota accounting' as const;
  const maxGas = BigInt(d.policy.maxGasPerCall);
  const maxFee = BigInt(d.policy.maxFeePerGas);
  return [
    {
      id: 'A1',
      group: A,
      title: 'C submits a context that names A as the sender',
      caller: 'ACCOUNT_C',
      expected: 'Denied(SenderMismatch)',
      ctx: () => contextFor(d, 'ACCOUNT_A', {}),
    },
    {
      id: 'A2',
      group: A,
      title: "C presents A's voucher for its own request",
      caller: 'ACCOUNT_C',
      expected: 'Denied(VoucherInvalid)',
      ctx: () => contextFor(d, 'ACCOUNT_C', { voucherHolder: 'ACCOUNT_A' }),
    },
    {
      id: 'A3',
      group: A,
      title: 'C, with no quota, asks with its own valid voucher',
      caller: 'ACCOUNT_C',
      expected: 'Denied(NoQuota)',
      ctx: () => contextFor(d, 'ACCOUNT_C', {}),
    },
    {
      id: 'A4',
      group: A,
      title: 'A calls ping on a contract that is not allowlisted',
      caller: 'ACCOUNT_A',
      expected: 'Denied(TargetNotAllowed)',
      ctx: () => contextFor(d, 'ACCOUNT_A', { to: d.otherApp }),
    },
    {
      id: 'A5',
      group: A,
      title: 'A calls pong, a selector that is not allowlisted',
      caller: 'ACCOUNT_A',
      expected: 'Denied(SelectorNotAllowed)',
      ctx: () => contextFor(d, 'ACCOUNT_A', { data: pong(1n) }),
    },
    {
      id: 'A6',
      group: A,
      title: 'A attaches 1 wei of value',
      caller: 'ACCOUNT_A',
      expected: 'Denied(ValueNotAllowed)',
      ctx: () => contextFor(d, 'ACCOUNT_A', { value: 1n }),
    },
    {
      id: 'A7',
      group: A,
      title: `A asks for gasLimit ${maxGas + 1n}, one above the cap`,
      caller: 'ACCOUNT_A',
      expected: 'Denied(GasLimitTooHigh)',
      ctx: () => contextFor(d, 'ACCOUNT_A', { gasLimit: maxGas + 1n }),
    },
    {
      id: 'A8',
      group: A,
      title: `A offers maxFeePerGas ${maxFee + 1n} wei, one above the cap`,
      caller: 'ACCOUNT_A',
      expected: 'Denied(FeeTooHigh)',
      ctx: () => contextFor(d, 'ACCOUNT_A', { maxFeePerGas: maxFee + 1n }),
    },
    {
      id: 'B1',
      group: B,
      title: 'A makes a valid request',
      caller: 'ACCOUNT_A',
      expected: 'None (accepted)',
      ctx: async () => (replay.ctx = await contextFor(d, 'ACCOUNT_A', {})),
    },
    {
      id: 'B2',
      group: B,
      title: 'A replays the voucher of B1',
      caller: 'ACCOUNT_A',
      expected: 'Denied(VoucherUsed)',
      ctx: async () => replay.ctx ?? contextFor(d, 'ACCOUNT_A', {}),
    },
    {
      id: 'B3',
      group: B,
      title: 'A asks again within the cooldown, with a fresh voucher',
      caller: 'ACCOUNT_A',
      expected: 'Denied(CooldownActive)',
      ctx: () => contextFor(d, 'ACCOUNT_A', {}),
    },
    {
      id: 'B4',
      group: B,
      title: 'B makes a valid request after all of the above',
      caller: 'ACCOUNT_B',
      expected: 'None (accepted)',
      ctx: () => contextFor(d, 'ACCOUNT_B', {}),
    },
  ];
}

async function runCase(d: Deployment, spec: CaseSpec): Promise<CaseResult> {
  const ctx = await spec.ctx();
  const call = await directWillPay(roleKey(spec.caller), d.sponsor, ctx);
  const pass = call.observedReason === spec.expected;
  console.log(`  ${spec.id} ${pass ? 'PASS' : 'FAIL'}  ${spec.title}: ${call.observedReason}  ${txUrl(call.hash)}`);
  return {
    ...call,
    id: spec.id,
    group: spec.group,
    title: spec.title,
    caller: roleAddress(spec.caller),
    expected: spec.expected,
    pass,
    explorer: txUrl(call.hash),
  };
}

interface SponsoredAttempt {
  readonly label: string;
  readonly payer: Address;
  readonly admission: 'accepted' | 'rejected';
  readonly rpcError?: string;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly attribution?: Attribution;
  readonly vaultCheck: string;
}

async function sponsoredAttempt(d: Deployment, label: string, role: Role, payer: Address): Promise<SponsoredAttempt> {
  const key = roleKey(role);
  const data = ping(1n);
  const payerData = payer === d.sponsor ? await voucherFor(d.sponsor, role, d.counter, data) : '0x';
  const p = await preflight({ sender: key, payer, to: d.counter, data, payerData });
  const vaultCheck = p.checks.find((c) => c.name === 'vault at or above water level')?.detail ?? '';
  const result = await sendSponsored(p.fields, key);
  if (result.broadcast === 'rejected') {
    console.log(`  ${label}: rejected at admission: ${result.rpcError}`);
    return { label, payer, admission: 'rejected', rpcError: result.rpcError, vaultCheck };
  }
  const attribution = await attribute(result.hash);
  console.log(`  ${label}: ${attribution.status}, paid by ${attribution.paidBy}  ${txUrl(result.hash)}`);
  return {
    label,
    payer,
    admission: 'accepted',
    hash: result.hash,
    explorer: txUrl(result.hash),
    attribution,
    vaultCheck,
  };
}

const quotas = async (d: Deployment): Promise<Record<string, QuotaSnapshot>> => ({
  ACCOUNT_A: await quotaOf(d.sponsor, roleAddress('ACCOUNT_A')),
  ACCOUNT_B: await quotaOf(d.sponsor, roleAddress('ACCOUNT_B')),
  ACCOUNT_C: await quotaOf(d.sponsor, roleAddress('ACCOUNT_C')),
});

export async function verifyCommand(): Promise<void> {
  const d = requireDeployment();
  for (const role of ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C'] as const) await ensureFunded(role, ACCOUNT_FLOAT);
  const roles: Role[] = ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C'];
  console.log(`Boundary verification of QuotaGuardSponsor ${d.sponsor}`);
  const initial = await snapshot(roles, { sponsor: d.sponsor, faucet: true });

  console.log('Sponsored transactions:');
  const sponsored = [await sponsoredAttempt(d, 'A via QuotaGuardSponsor', 'ACCOUNT_A', d.sponsor)];
  const control = await sponsoredAttempt(d, 'B control via FaucetSponsor', 'ACCOUNT_B', FAUCET_SPONSOR);
  const quotaAfterControl = await quotas(d);

  const replay: { ctx?: PaymentContext } = {};
  const results: CaseResult[] = [];
  let afterIdentityCases: Record<string, QuotaSnapshot> | undefined;
  console.log('Boundary cases (direct willPay, msg.sender = the account itself):');
  for (const spec of cases(d, replay)) {
    if (spec.id === 'B1') afterIdentityCases = await quotas(d);
    results.push(await runCase(d, spec));
  }
  const final = await snapshot(roles, { sponsor: d.sponsor, faucet: true });

  const passed = results.filter((r) => r.pass).length;
  writeJson(VERIFY_EVIDENCE, {
    generatedAt: new Date().toISOString(),
    sponsor: d.sponsor,
    counter: d.counter,
    otherApp: d.otherApp,
    policy: d.policy,
    snapshots: { initial, quotaAfterControl, afterIdentityCases, final },
    sponsored,
    control,
    cases: results,
    summary: `${passed}/${results.length} boundary cases behaved as expected`,
  });
  console.log(`\n${passed}/${results.length} cases as expected. Wrote ${VERIFY_EVIDENCE}`);
  if (passed !== results.length) process.exitCode = 1;
}
