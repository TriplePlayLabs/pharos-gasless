// Deployment record, evidence files and a tiny argument parser.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getAddress, isAddress, type Address, type Hex } from 'viem';

export const DEPLOYMENT_FILE = 'deployments/atlantic.json';

export interface Deployment {
  readonly chainId: number;
  readonly sponsor: Address;
  readonly counter: Address;
  readonly otherApp: Address;
  readonly owner: Address;
  readonly issuer: Address;
  readonly txs: Readonly<Record<string, Hex>>;
  readonly deployedAtBlock: string;
  readonly policy: {
    readonly maxGasPerCall: string;
    readonly cooldownSeconds: string;
    readonly maxFeePerGas: string;
    readonly allowValue: boolean;
  };
  readonly poolCapWei: string;
  readonly accounts: Readonly<Record<string, { address: Address; txLimit: number; budgetWei: string }>>;
}

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
}

export function loadDeployment(): Deployment | undefined {
  const d = readJson<Deployment>(DEPLOYMENT_FILE);
  if (!d) return undefined;
  for (const key of ['sponsor', 'counter', 'otherApp', 'owner', 'issuer'] as const) {
    if (!isAddress(d[key])) throw new Error(`${DEPLOYMENT_FILE}: ${key} is not an address`);
  }
  return { ...d, sponsor: getAddress(d.sponsor), counter: getAddress(d.counter), otherApp: getAddress(d.otherApp) };
}

export function requireDeployment(): Deployment {
  const d = loadDeployment();
  if (!d) throw new Error(`no ${DEPLOYMENT_FILE}: run pnpm gasless deploy first`);
  return d;
}

export interface Args {
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, string | true>>;
}

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split('=', 2);
    if (!name) continue;
    const next = argv[i + 1];
    if (inline !== undefined) flags[name] = inline;
    else if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next;
      i++;
    } else flags[name] = true;
  }
  return { positional, flags };
}

export function flag(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === 'string' ? v : undefined;
}
