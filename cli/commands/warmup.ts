// pnpm gasless warmup: the FaucetSponsor warmup with a brand-new throwaway account.
//   1. a 0x53 from an account that does not exist yet       -> rejected at admission (errcode 80004)
//   2. fund it with 0.001 PHRS, resend the same signed tx   -> included, the vault pays, sender pays 0
//   3. a body that reverts (GaslessCounter.ping(0))         -> included, status 0: who pays?
//   4. a request above the faucet allowance                 -> what willPay rejection looks like on chain
// The throwaway key lives only in memory; it is never written or printed.
import { encodeFunctionData, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { accountState } from '../lib/accounts.ts';
import { counterAbi, faucetSponsorAbi } from '../lib/abi.ts';
import { FAUCET_SPONSOR, roleKey, txUrl, type RoleKey } from '../lib/config.ts';
import { attribute, type Attribution } from '../lib/attribution.ts';
import { faucetAllowance } from '../lib/evidence.ts';
import { phrs, preflight, sendNormal, sendSponsored, type Preflight } from '../lib/send.ts';
import { loadDeployment, writeJson } from '../lib/store.ts';

const ACTIVATION_WEI = parseEther('0.001');
const REVERT_GAS_LIMIT = 120_000n;
const OVER_ALLOWANCE_GAS_LIMIT = 15_000_000n;
export const WARMUP_EVIDENCE = 'evidence/warmup.json';

interface Step {
  readonly name: string;
  readonly expectation: string;
  readonly preflight?: Record<string, string>;
  readonly hash?: Hex;
  readonly explorer?: string;
  readonly admission: 'accepted' | 'rejected' | 'n/a';
  readonly rpcError?: string;
  readonly status?: string;
  readonly attribution?: Attribution;
  readonly faucetAllowanceAfterWei: string;
  readonly observed: string;
}

const summarize = (p: Preflight): Record<string, string> =>
  Object.fromEntries(p.checks.map((c) => [c.name, `${c.ok ? 'PASS' : 'FAIL'}: ${c.detail}`]));

async function stateLine(address: Address): Promise<Record<string, string | boolean>> {
  const s = await accountState(address);
  const allowance = await faucetAllowance(address);
  return {
    exists: s.exists,
    nonce: s.nonce.toString(),
    balanceWei: s.balanceWei.toString(),
    faucetAllowanceWei: allowance.toString(),
  };
}

async function sponsoredStep(
  key: RoleKey,
  name: string,
  expectation: string,
  to: Address,
  data: Hex,
  gasLimit?: bigint,
): Promise<Step> {
  const p = await preflight({ sender: key, payer: FAUCET_SPONSOR, to, data, gasLimit });
  const result = await sendSponsored(p.fields, key);
  const allowance = (await faucetAllowance(key.address)).toString();
  if (result.broadcast === 'rejected') {
    console.log(`  ${name}: rejected at admission: ${result.rpcError}`);
    return {
      name,
      expectation,
      preflight: summarize(p),
      admission: 'rejected',
      rpcError: result.rpcError,
      faucetAllowanceAfterWei: allowance,
      observed: `node refused the transaction: ${result.rpcError}`,
    };
  }
  const a = await attribute(result.hash);
  console.log(`  ${name}: ${a.status}, paid by ${a.paidBy}  ${txUrl(result.hash)}`);
  return {
    name,
    expectation,
    preflight: summarize(p),
    hash: result.hash,
    explorer: txUrl(result.hash),
    admission: 'accepted',
    status: a.status,
    attribution: a,
    faucetAllowanceAfterWei: allowance,
    observed: a.explanation,
  };
}

export async function warmupCommand(): Promise<void> {
  const privateKey = generatePrivateKey();
  const key: RoleKey = { role: 'WARMUP', address: privateKeyToAddress(privateKey), privateKey };
  const d = loadDeployment();
  const to = d?.counter ?? FAUCET_SPONSOR;
  const okBody: Hex = d
    ? encodeFunctionData({ abi: counterAbi, functionName: 'ping', args: [1n] })
    : encodeFunctionData({ abi: faucetSponsorAbi, functionName: 'currentPeriod' });
  console.log(`Warmup on FaucetSponsor ${FAUCET_SPONSOR} with throwaway account ${key.address}`);

  const before = await stateLine(key.address);
  const steps: Step[] = [];

  // 1 + 2: sign once, send before and after activation.
  const p = await preflight({ sender: key, payer: FAUCET_SPONSOR, to, data: okBody });
  const first = await sendSponsored(p.fields, key);
  steps.push({
    name: 'not activated',
    expectation: 'the node refuses a sender that does not exist in state',
    preflight: summarize(p),
    hash: first.broadcast === 'accepted' ? first.hash : undefined,
    admission: first.broadcast,
    rpcError: first.rpcError,
    faucetAllowanceAfterWei: (await faucetAllowance(key.address)).toString(),
    observed:
      first.broadcast === 'rejected'
        ? `rejected at admission: ${first.rpcError}`
        : `accepted without activation (${first.hash})`,
  });
  console.log(`  not activated: ${first.broadcast} ${first.rpcError ?? first.hash}`);

  const funding = await sendNormal(roleKey('FUNDER'), { to: key.address, value: ACTIVATION_WEI, gas: 21_000n });
  console.log(`  activation: funded ${phrs(ACTIVATION_WEI)}  ${txUrl(funding.hash)}`);
  const activated = await stateLine(key.address);

  if (first.broadcast === 'rejected') {
    const again = await sendSponsored(p.fields, key);
    const a = again.broadcast === 'accepted' && again.receipt ? await attribute(again.hash) : undefined;
    steps.push({
      name: 'activated, same signed transaction',
      expectation: 'included; the FaucetSponsor vault pays, the sender pays nothing',
      hash: again.hash,
      explorer: txUrl(again.hash),
      admission: again.broadcast,
      rpcError: again.rpcError,
      status: a?.status,
      attribution: a,
      faucetAllowanceAfterWei: (await faucetAllowance(key.address)).toString(),
      observed: a?.explanation ?? `not included: ${again.rpcError ?? 'no receipt'}`,
    });
    console.log(`  activated resend: ${a?.status ?? again.rpcError}, paid by ${a?.paidBy}  ${txUrl(again.hash)}`);
  }

  if (d) {
    steps.push(
      await sponsoredStep(
        key,
        'application revert',
        'the body reverts (ping(0)); the payer still pays for the gas used',
        d.counter,
        encodeFunctionData({ abi: counterAbi, functionName: 'ping', args: [0n] }),
        REVERT_GAS_LIMIT,
      ),
    );
  }
  steps.push(
    await sponsoredStep(
      key,
      'above allowance',
      'gasLimit × price exceeds the remaining faucet allowance, so willPay rejects',
      to,
      okBody,
      OVER_ALLOWANCE_GAS_LIMIT,
    ),
  );

  const after = await stateLine(key.address);
  writeJson(WARMUP_EVIDENCE, {
    generatedAt: new Date().toISOString(),
    payer: FAUCET_SPONSOR,
    sender: key.address,
    activationTx: funding.hash,
    snapshots: { before, activated, after },
    steps,
  });
  console.log(`\nWrote ${WARMUP_EVIDENCE}`);
}
