// pnpm gasless preflight|send --as A --payer quota|faucet|targeted|0x… [--target counter|other|0x…]
//   [--call ping:1|pong:1|0x…] [--value WEI] [--gas N] [--max-fee-gwei N] [--voucher own|A|B|C|none]
// pnpm gasless report <hash> [<hash> …]
import { encodeFunctionData, getAddress, isAddress, isHex, parseGwei, type Address, type Hex } from 'viem';

import { attribute } from '../lib/attribution.ts';
import { counterAbi } from '../lib/abi.ts';
import {
  ATLANTIC_CHAIN_ID,
  FAUCET_SPONSOR,
  TARGETED_SPONSOR,
  roleAddress,
  roleKey,
  txUrl,
  type Role,
} from '../lib/config.ts';
import { preflight, sendSponsored, type Preflight, type SponsoredRequest } from '../lib/send.ts';
import { issueVoucher, selectorOf } from '../lib/sponsorship.ts';
import { flag, loadDeployment, type Args } from '../lib/store.ts';

const ROLE_ALIASES: Record<string, Role> = { A: 'ACCOUNT_A', B: 'ACCOUNT_B', C: 'ACCOUNT_C', W: 'WARMUP' };

export function roleOf(name: string): Role {
  const role = ROLE_ALIASES[name.toUpperCase()] ?? name.toUpperCase();
  return role as Role;
}

function resolvePayer(name: string): Address {
  if (name === 'faucet') return FAUCET_SPONSOR;
  if (name === 'targeted') return TARGETED_SPONSOR;
  if (name === 'quota') {
    const d = loadDeployment();
    if (!d) throw new Error('no deployment: run pnpm gasless deploy');
    return d.sponsor;
  }
  if (isAddress(name)) return getAddress(name);
  throw new Error(`--payer must be quota, faucet, targeted or an address`);
}

function resolveTarget(name: string | undefined): Address {
  const d = loadDeployment();
  if (!name || name === 'counter') {
    if (!d) throw new Error('no deployment for --target counter; pass --target 0x…');
    return d.counter;
  }
  if (name === 'other') {
    if (!d) throw new Error('no deployment for --target other');
    return d.otherApp;
  }
  if (isAddress(name)) return getAddress(name);
  throw new Error('--target must be counter, other or an address');
}

function resolveCall(spec: string | undefined): Hex {
  const s = spec ?? 'ping:1';
  if (isHex(s)) return s;
  const [fn, arg] = s.split(':');
  if (fn !== 'ping' && fn !== 'pong') throw new Error('--call must be ping:N, pong:N or raw calldata');
  return encodeFunctionData({ abi: counterAbi, functionName: fn, args: [BigInt(arg ?? '1')] });
}

/** Fresh voucher nonces: milliseconds since epoch, so reruns never collide. */
let lastVoucherNonce = 0n;
export function freshVoucherNonce(): bigint {
  const now = BigInt(Date.now());
  lastVoucherNonce = now > lastVoucherNonce ? now : lastVoucherNonce + 1n;
  return lastVoucherNonce;
}

export async function voucherFor(sponsor: Address, holder: Role, target: Address, data: Hex): Promise<Hex> {
  return issueVoucher(
    {
      sender: roleAddress(holder),
      target,
      selector: selectorOf(data),
      nonce: freshVoucherNonce(),
      expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
    },
    sponsor,
    ATLANTIC_CHAIN_ID,
    roleKey('ISSUER').privateKey,
  );
}

export async function requestFromArgs(args: Args): Promise<SponsoredRequest> {
  const sender = roleKey(roleOf(flag(args, 'as') ?? 'A'));
  const payer = resolvePayer(flag(args, 'payer') ?? 'quota');
  const to = resolveTarget(flag(args, 'target'));
  const data = resolveCall(flag(args, 'call'));
  const d = loadDeployment();
  const voucherMode = flag(args, 'voucher') ?? (d && payer === d.sponsor ? 'own' : 'none');
  const payerData =
    voucherMode === 'none'
      ? '0x'
      : await voucherFor(payer, voucherMode === 'own' ? sender.role : roleOf(voucherMode), to, data);
  const gas = flag(args, 'gas');
  const maxFee = flag(args, 'max-fee-gwei');
  const value = flag(args, 'value');
  return {
    sender,
    payer,
    to,
    data,
    payerData,
    value: value ? BigInt(value) : undefined,
    gasLimit: gas ? BigInt(gas) : undefined,
    maxFeePerGas: maxFee ? parseGwei(maxFee) : undefined,
  };
}

export function printPreflight(p: Preflight): void {
  console.log(`0x53 nonce ${p.fields.nonce} to ${p.fields.to} (${p.fields.data.slice(0, 10)})`);
  console.log(`  payer ${p.fields.payer}, gasLimit ${p.fields.gasLimit}, maxFee ${p.fields.maxFeePerGas} wei`);
  for (const ch of p.checks) console.log(`  ${ch.ok ? 'PASS' : 'FAIL'}  ${ch.name}: ${ch.detail}`);
  console.log(p.ok ? '  verdict: ready to broadcast' : '  verdict: the node or the payer will reject this request');
}

export async function preflightCommand(args: Args): Promise<void> {
  printPreflight(await preflight(await requestFromArgs(args)));
}

export async function sendCommand(args: Args): Promise<void> {
  const req = await requestFromArgs(args);
  const p = await preflight(req);
  printPreflight(p);
  if (!p.ok && args.flags.force !== true) {
    console.log('Not broadcasting (pass --force to send anyway and observe the chain).');
    return;
  }
  const result = await sendSponsored(p.fields, req.sender);
  if (result.broadcast === 'rejected') {
    console.log(`Rejected at admission: ${result.rpcError}`);
    return;
  }
  console.log(`Included: ${result.receipt?.status ?? 'no receipt yet'}  ${txUrl(result.hash)}`);
  if (result.receipt) console.log(JSON.stringify(await attribute(result.hash), null, 2));
}

export async function reportCommand(hashes: readonly string[]): Promise<void> {
  if (hashes.length === 0) throw new Error('usage: pnpm gasless report <txHash> [<txHash> …]');
  for (const h of hashes) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error(`not a transaction hash: ${h}`);
    console.log(JSON.stringify(await attribute(h as Hex), null, 2));
  }
}
