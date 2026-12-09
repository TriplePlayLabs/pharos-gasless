// Demo server settings from environment variables, validated at startup. Locally `.env` fills them; on
// Cloud Run the service's env vars (keys from Secret Manager) do. See docs/deploy.md.
import { parseEther } from 'viem';

/** The demo never loads FUNDER: it activates wallets from DEMO_FUNDER, a separate low-balance key. */
export const REQUIRED_KEYS = ['DEMO_FUNDER_PRIVATE_KEY', 'SPONSOR_OWNER_PRIVATE_KEY', 'ISSUER_PRIVATE_KEY'] as const;

export interface DemoSettings {
  readonly host: string;
  readonly port: number;
  readonly allowedHosts: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly minHeadroomWei: bigint;
  readonly activationsPerMinute: number;
  readonly activationsPerHour: number;
  readonly activationsPerClientPerHour: number;
  /**
   * How many proxies in front of the server append to X-Forwarded-For. 0: use the socket address (local).
   * 1: the last entry (Cloud Run with run.app or a domain mapping). 2: the second to last (behind a Google
   * HTTPS load balancer, which appends the client and then its own address). Earlier entries are client-made.
   */
  readonly trustedProxyHops: number;
  readonly vouchersPerAddressPerHour: number;
  readonly vouchersPerHour: number;
  readonly dailyBudgetWei: bigint;
}

type Env = Readonly<Record<string, string | undefined>>;

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function phrs(env: Env, name: string, fallback: string): bigint {
  const raw = env[name] || fallback;
  if (!/^\d+(\.\d{1,18})?$/.test(raw)) throw new Error(`${name} must be a PHRS amount such as 0.02`);
  return parseEther(raw);
}

function flagOn(env: Env, name: string): boolean {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '' || raw === '0' || raw === 'false' || raw === 'no') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  throw new Error(`${name} must be true or false`);
}

/** Names of the required key variables that are missing (values are never read here). */
export function missingKeys(env: Env): string[] {
  return REQUIRED_KEYS.filter((name) => !env[name]);
}

export function parseSettings(env: Env): DemoSettings {
  const missing = missingKeys(env);
  if (missing.length > 0) throw new Error(`missing required secrets: ${missing.join(', ')}`);
  const port = int(env, 'PORT', int(env, 'DEMO_PORT', 8788, 1024, 65_535), 1, 65_535);
  const host = env.DEMO_HOST || '127.0.0.1';
  if (!/^[0-9a-zA-Z.:-]+$/.test(host)) throw new Error('DEMO_HOST must be a host name or IP address');
  const extra = (env.DEMO_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const h of extra) {
    if (!/^[0-9a-z.-]+(:\d+)?$/.test(h)) throw new Error(`DEMO_ALLOWED_HOSTS: ${h} is not a host name`);
  }
  return {
    host,
    port,
    allowedHosts: new Set([`localhost:${port}`, `127.0.0.1:${port}`, ...extra]),
    disabled: flagOn(env, 'DEMO_DISABLED'),
    minHeadroomWei: phrs(env, 'DEMO_MIN_HEADROOM_PHRS', '0.02'),
    activationsPerMinute: int(env, 'DEMO_ACTIVATIONS_PER_MINUTE', 3, 1, 1_000),
    activationsPerHour: int(env, 'DEMO_ACTIVATIONS_PER_HOUR', 20, 1, 10_000),
    activationsPerClientPerHour: int(env, 'DEMO_ACTIVATIONS_PER_CLIENT_PER_HOUR', 3, 1, 1_000),
    trustedProxyHops: int(env, 'DEMO_TRUSTED_PROXY_HOPS', 0, 0, 2),
    vouchersPerAddressPerHour: int(env, 'DEMO_VOUCHERS_PER_ADDRESS_PER_HOUR', 3, 1, 100),
    vouchersPerHour: int(env, 'DEMO_VOUCHERS_PER_HOUR', 30, 1, 10_000),
    dailyBudgetWei: phrs(env, 'DEMO_DAILY_BUDGET_PHRS', '0.005'),
  };
}

/**
 * The client's address for rate limiting. Entries a client puts in X-Forwarded-For come first, and each
 * trusted proxy appends one, so only the entry `hops` from the end can be trusted.
 */
export function clientAddress(
  socketAddress: string | undefined,
  forwardedFor: string | undefined,
  hops: number,
): string {
  if (hops === 0) return socketAddress ?? 'unknown';
  const entries = (forwardedFor ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  return entries[entries.length - hops] ?? socketAddress ?? 'unknown';
}
