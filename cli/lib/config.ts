// Network constants for Pharos Atlantic Testnet and how each was established (see README, "Findings").
import { defineChain, getAddress, isAddress, isHex, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { existsSync } from 'node:fs';

export const ATLANTIC_CHAIN_ID = 688_689;
export const PUBLIC_RPC_URL = 'https://atlantic.dplabs-internal.com';
export const EXPLORER_URL = 'https://atlantic.pharosscan.xyz';

/** SponsorRegistry proxy: emitted `Locked` when the TargetedSponsor ran fundAndLock() (tx 0xf8863d34…). */
export const SPONSOR_REGISTRY: Address = '0x6971878D08a820dCd2ac83a879752788aDE4F6C5';
/** Permissionless warmup sponsor (ERC-1967 proxy, implementation 0x26851c8d…). */
export const FAUCET_SPONSOR: Address = '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356';
/** Core challenge sponsor (ERC-1967 proxy, implementation 0x1c3eefb9…). */
export const TARGETED_SPONSOR: Address = '0x78e4F60a08118F57b63f063bAC296cC38a4adA66';

/** Multicall3 at its canonical address; deployed on Atlantic (3,808 bytes of code). */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

/** M: `consensus.max_block_txs_size` from the ChainConfig system contract (0x3100…0000). */
export const MAX_TXS_PER_BLOCK = 1000n;
/** G: maximum gas per transaction; the proposal's authorization cap is min(G, 20,000,000). */
export const MAX_GAS_PER_TX = 20_000_000n;
/** Base fee observed on every Atlantic block (`chain.gas_price` = 1 gwei). */
export const BASE_FEE_WEI = 1_000_000_000n;

export const atlantic = defineChain({
  id: ATLANTIC_CHAIN_ID,
  name: 'Pharos Atlantic Testnet',
  nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 },
  rpcUrls: { default: { http: [PUBLIC_RPC_URL] } },
  blockExplorers: { default: { name: 'PharosScan', url: EXPLORER_URL } },
  testnet: true,
});

export const txUrl = (hash: Hex): string => `${EXPLORER_URL}/tx/${hash}`;
export const addressUrl = (address: Address): string => `${EXPLORER_URL}/address/${address}`;

export const ROLES = [
  'FUNDER',
  'SPONSOR_OWNER',
  'ISSUER',
  'ACCOUNT_A',
  'ACCOUNT_B',
  'ACCOUNT_C',
  'WARMUP',
  'DEMO_FUNDER',
] as const;
export type Role = (typeof ROLES)[number];

export interface RoleKey {
  readonly role: Role;
  readonly address: Address;
  readonly privateKey: Hex;
}

let envLoaded = false;

/** Loads `.env` once (shell variables win) and never prints its contents. */
export function loadEnv(): void {
  if (envLoaded) return;
  envLoaded = true;
  if (existsSync('.env')) process.loadEnvFile('.env');
}

/** Validates an RPC URL: https only, no user or password in it. */
export function checkRpcUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PHAROS_RPC_URL must be an https URL');
  }
  if (url.protocol !== 'https:') throw new Error('PHAROS_RPC_URL must be an https URL');
  if (url.username || url.password) {
    throw new Error('PHAROS_RPC_URL must not contain a user or password; use a URL without credentials');
  }
  return raw;
}

export function rpcUrl(): string {
  loadEnv();
  return checkRpcUrl(process.env.PHAROS_RPC_URL || PUBLIC_RPC_URL);
}

/**
 * Removes the configured RPC URL (which may carry an API key in its path or query) from text that is
 * about to be printed or logged. viem puts the request URL in its error messages.
 */
export function redact(text: string): string {
  loadEnv();
  const configured = process.env.PHAROS_RPC_URL;
  if (!configured || configured === PUBLIC_RPC_URL) return text;
  let out = text.split(configured).join('<PHAROS_RPC_URL>');
  try {
    const { origin } = new URL(configured);
    // Any other URL on the same host, e.g. with a different path or query, is redacted as well.
    out = out.replace(new RegExp(`${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\S*`, 'g'), '<PHAROS_RPC_URL>');
  } catch {
    // An unparsable URL was already rejected by checkRpcUrl; nothing more to redact.
  }
  return out;
}

/** An error's message, safe to print. */
export function errorText(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

/** Reads and validates a role's private key from the environment. */
export function roleKey(role: Role): RoleKey {
  loadEnv();
  const raw = process.env[`${role}_PRIVATE_KEY`];
  if (!raw) throw new Error(`${role}_PRIVATE_KEY is not set (run: pnpm gasless keys)`);
  const privateKey = (raw.startsWith('0x') ? raw : `0x${raw}`) as Hex;
  if (!isHex(privateKey) || privateKey.length !== 66) throw new Error(`${role}_PRIVATE_KEY is not a 32-byte hex key`);
  const address = privateKeyToAddress(privateKey);
  const declared = process.env[`${role}_ADDRESS`];
  if (declared && (!isAddress(declared) || getAddress(declared) !== address)) {
    throw new Error(`${role}_ADDRESS does not match ${role}_PRIVATE_KEY`);
  }
  return { role, address, privateKey };
}

export function roleAddress(role: Role): Address {
  loadEnv();
  const declared = process.env[`${role}_ADDRESS`];
  if (declared && isAddress(declared)) return getAddress(declared);
  return roleKey(role).address;
}

export function hasRole(role: Role): boolean {
  loadEnv();
  return Boolean(process.env[`${role}_PRIVATE_KEY`]);
}
