// Demo server settings from environment variables, validated at startup. Locally `.env` fills them; on
// Cloud Run the service's env vars (keys from Secret Manager) do. See docs/deploy.md.
import { parseEther } from 'viem';

/**
 * Keys per policy. The demo never loads FUNDER: it activates wallets from DEMO_FUNDER, a separate
 * low-balance key. On v2 the quota manager (which can only create quotas for new accounts) replaces the
 * owner key; v1 needs the owner key and therefore runs only on localhost.
 */
export const REQUIRED_KEYS = {
  v1: ['DEMO_FUNDER_PRIVATE_KEY', 'SPONSOR_OWNER_PRIVATE_KEY', 'ISSUER_PRIVATE_KEY'],
  v2: ['DEMO_FUNDER_PRIVATE_KEY', 'QUOTA_MANAGER_PRIVATE_KEY', 'ISSUER_PRIVATE_KEY'],
} as const;
/** Keys a public server must not hold at all. */
export const FORBIDDEN_PUBLIC_KEYS = ['SPONSOR_OWNER_PRIVATE_KEY', 'FUNDER_PRIVATE_KEY'] as const;
export type PolicyVersion = keyof typeof REQUIRED_KEYS;

export interface DemoSettings {
  readonly policy: PolicyVersion;
  /** Listening beyond loopback or answering other host names: the owner key is refused. */
  readonly isPublic: boolean;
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
  readonly requestsPerClientPerMinute: number;
  readonly requestsPerMinute: number;
  /** An activated wallet that has not sent within this time gets its quota expired (v2). */
  readonly activationTtlSeconds: number;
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
export function missingKeys(env: Env, policy: PolicyVersion = 'v2'): string[] {
  return REQUIRED_KEYS[policy].filter((name) => !env[name]);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function parseSettings(env: Env): DemoSettings {
  const policyRaw = env.DEMO_POLICY || 'v2';
  if (policyRaw !== 'v1' && policyRaw !== 'v2') throw new Error('DEMO_POLICY must be v1 or v2');
  const policy: PolicyVersion = policyRaw;
  const missing = missingKeys(env, policy);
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
  const isPublic = !LOOPBACK_HOSTS.has(host) || extra.length > 0;
  if (isPublic && policy === 'v1') {
    throw new Error('DEMO_POLICY=v1 needs the owner key and runs only on localhost; use v2 for a public demo');
  }
  const forbidden = isPublic ? FORBIDDEN_PUBLIC_KEYS.filter((name) => env[name]) : [];
  if (forbidden.length > 0) throw new Error(`a public demo must not hold ${forbidden.join(', ')}; remove them`);
  return {
    policy,
    isPublic,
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
    requestsPerClientPerMinute: int(env, 'DEMO_REQUESTS_PER_CLIENT_PER_MINUTE', 30, 1, 10_000),
    requestsPerMinute: int(env, 'DEMO_REQUESTS_PER_MINUTE', 300, 1, 100_000),
    activationTtlSeconds: int(env, 'DEMO_ACTIVATION_TTL_SECONDS', 900, 60, 86_400),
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
  if (hops === 0) return clientKey(socketAddress ?? 'unknown');
  const entries = (forwardedFor ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  return clientKey(entries[entries.length - hops] ?? socketAddress ?? 'unknown');
}

/**
 * The rate-limit key for an address: IPv4 as is, IPv6 by its /64 (one subscriber usually holds a whole
 * /64, so per-address limits would be trivial to dodge). IPv4-mapped IPv6 counts as IPv4.
 */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = ip.includes('::')
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (full.length !== 8 || full.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `${full
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}
