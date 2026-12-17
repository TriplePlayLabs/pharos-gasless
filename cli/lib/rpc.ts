// A viem client that stays inside the public RPC's limits (500 requests per 5 minutes):
// requests are serialized, spaced out, and retried with backoff when the node rate-limits.
import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  type Account,
  type EIP1193RequestFn,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { atlantic, rpcUrl, type SignerKey } from './config.ts';

const MIN_INTERVAL_MS = Number(process.env.PHAROS_RPC_MIN_INTERVAL_MS || 650);
const MAX_RETRIES = 6;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let queue: Promise<unknown> = Promise.resolve();
let lastRequestAt = 0;
let requestCount = 0;

function isRateLimit(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${String((err as { details?: unknown }).details ?? '')}` : '';
  return /-32011|cu limit|429|Too Many Requests|Request too fast/i.test(text);
}

function throttled(inner: EIP1193RequestFn): EIP1193RequestFn {
  const run = async (args: Parameters<EIP1193RequestFn>[0]): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();
      requestCount++;
      try {
        return await inner(args as never);
      } catch (err) {
        if (!isRateLimit(err) || attempt >= MAX_RETRIES) throw err;
        await sleep(2_000 * (attempt + 1));
      }
    }
  };
  return ((args: Parameters<EIP1193RequestFn>[0]) => {
    const next = queue.then(() => run(args));
    queue = next.catch(() => undefined);
    return next;
  }) as EIP1193RequestFn;
}

let transport: ReturnType<typeof custom> | undefined;

function sharedTransport(): ReturnType<typeof custom> {
  if (!transport) {
    const base = http(rpcUrl(), { retryCount: 0, timeout: 30_000 })({ chain: atlantic, retryCount: 0 });
    transport = custom({ request: throttled(base.request) }, { retryCount: 0 });
  }
  return transport;
}

let publicClient: PublicClient | undefined;

export function client(): PublicClient {
  publicClient ??= createPublicClient({ chain: atlantic, transport: sharedTransport(), pollingInterval: 1_500 });
  return publicClient;
}

export function wallet(key: SignerKey): WalletClient & { account: Account } {
  return createWalletClient({
    chain: atlantic,
    transport: sharedTransport(),
    account: privateKeyToAccount(key.privateKey),
  }) as WalletClient & { account: Account };
}

/** Raw JSON-RPC call through the same throttle (for Pharos-specific fields and methods). */
export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  return (await client().request({ method: method as never, params: params as never })) as T;
}

export function requestsSent(): number {
  return requestCount;
}
