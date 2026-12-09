// Deployment record, evidence files and a tiny argument parser.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getAddress, isAddress, type Hex } from 'viem';
import { z } from 'zod';

import { ATLANTIC_CHAIN_ID, roleKey, type RoleKey } from './config.ts';

export const DEPLOYMENT_FILE = 'deployments/atlantic.json';

const address = z
  .string()
  .refine((v) => isAddress(v), 'not an address')
  .transform((v) => getAddress(v));
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'not a transaction hash') as unknown as z.ZodType<Hex>;
const decimal = z.string().regex(/^\d+$/, 'not a decimal integer');

const DeploymentSchema = z.object({
  chainId: z.literal(ATLANTIC_CHAIN_ID),
  sponsor: address,
  counter: address,
  otherApp: address,
  owner: address,
  issuer: address,
  txs: z.record(z.string(), hash),
  deployedAtBlock: decimal,
  policy: z.object({
    maxGasPerCall: decimal,
    cooldownSeconds: decimal,
    maxFeePerGas: decimal,
    allowValue: z.boolean(),
  }),
  poolCapWei: decimal,
  accounts: z.record(z.string(), z.object({ address, txLimit: z.number().int().nonnegative(), budgetWei: decimal })),
  /** QuotaGuardSponsorV2 with its session forwarder, once `pnpm gasless deploy-v2` has run. */
  v2: z
    .object({
      sponsor: address,
      forwarder: address,
      sessionCounter: address,
      quotaManager: address,
      activation: z.object({ txLimit: z.number().int().positive(), budgetWei: decimal, managerSubCapWei: decimal }),
      deployedAtBlock: decimal,
      txs: z.record(z.string(), hash),
    })
    .optional(),
});

export type Deployment = z.infer<typeof DeploymentSchema>;

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
}

export function parseDeployment(raw: unknown): Deployment {
  const parsed = DeploymentSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${DEPLOYMENT_FILE}: ${issue?.path.join('.') || '(root)'} ${issue?.message ?? 'is invalid'}`);
  }
  return parsed.data;
}

export function loadDeployment(): Deployment | undefined {
  const raw = readJson(DEPLOYMENT_FILE);
  return raw === undefined ? undefined : parseDeployment(raw);
}

export function requireDeployment(): Deployment {
  const d = loadDeployment();
  if (!d) throw new Error(`no ${DEPLOYMENT_FILE}: run pnpm gasless deploy first`);
  return d;
}

/** The owner key, refused unless it is the owner recorded in the deployment. */
export function ownerKeyFor(d: Deployment): RoleKey {
  const key = roleKey('SPONSOR_OWNER');
  if (key.address !== d.owner) {
    throw new Error(`SPONSOR_OWNER_PRIVATE_KEY is ${key.address}, not the deployment's owner ${d.owner}`);
  }
  return key;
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
