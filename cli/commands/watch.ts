// pnpm gasless watch [--interval S] [--warn-below PHRS] [--webhook URL] [--accounts 0x…,0x…]
//                     [--top-up PHRS --max-total PHRS [--dry-run]] [--once]
import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from 'viem';

import { quotaGuardAbi } from '../lib/abi.ts';
import { loadEnv, roleKey, txUrl } from '../lib/config.ts';
import { sendNormal } from '../lib/send.ts';
import { flag, requireDeployment, type Args } from '../lib/store.ts';
import { readVault, type WatchedAccount } from '../lib/vaultReads.ts';
import {
  parseInterval,
  parsePhrs,
  parseWebhookUrl,
  type AlertPayload,
  type Level,
  type TopUpConfig,
} from '../lib/watch.ts';
import { INITIAL_STATE, runRound, type WatchDeps, type WatchOptions, type WatchState } from '../lib/watchRound.ts';

const WEBHOOK_TIMEOUT_MS = 10_000;

/** Exit codes of `--once`: 0 ok, 2 below the threshold, 3 the node refuses the vault. 1 is an error. */
export const ONCE_EXIT_CODES: Readonly<Record<Level, number>> = { ok: 0, warn: 2, critical: 3 };

function parseTopUp(args: Args): TopUpConfig | undefined {
  const amount = flag(args, 'top-up');
  const maxTotal = flag(args, 'max-total');
  if (amount === undefined && maxTotal === undefined) {
    if (args.flags['top-up'] === true) throw new Error('--top-up needs an amount in PHRS');
    return undefined;
  }
  if (amount === undefined || maxTotal === undefined) throw new Error('--top-up and --max-total go together');
  const amountWei = parsePhrs('--top-up', amount);
  const maxTotalWei = parsePhrs('--max-total', maxTotal);
  if (amountWei > maxTotalWei) throw new Error('--top-up must not exceed --max-total');
  return { amountWei, maxTotalWei, dryRun: args.flags['dry-run'] === true };
}

function parseAccounts(raw: string | undefined): WatchedAccount[] {
  if (!raw) return [];
  return raw.split(',').map((s) => {
    if (!isAddress(s.trim())) throw new Error(`--accounts: ${s} is not an address`);
    const address = getAddress(s.trim());
    return { label: `${address.slice(0, 6)}…${address.slice(-4)}`, address };
  });
}

async function postJson(url: URL, payload: AlertPayload): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}

function deps(sponsor: Address, owner: Address, accounts: readonly WatchedAccount[], webhook?: URL): WatchDeps {
  return {
    read: () => readVault(sponsor, owner, accounts),
    fundVault: async (amountWei: bigint): Promise<Hex> => {
      const data = encodeFunctionData({ abi: quotaGuardAbi, functionName: 'fundVault' });
      const { hash, receipt } = await sendNormal(roleKey('SPONSOR_OWNER'), { to: sponsor, data, value: amountWei });
      if (receipt.status !== 'success') throw new Error(`fundVault reverted: ${txUrl(hash)}`);
      return hash;
    },
    postAlert: (payload) => (webhook ? postJson(webhook, payload) : Promise.resolve()),
    log: (line) => console.log(line),
    now: () => new Date(),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function watchCommand(args: Args): Promise<void> {
  loadEnv();
  const d = requireDeployment();
  const intervalSeconds = parseInterval(flag(args, 'interval'));
  const warnBelow = flag(args, 'warn-below');
  const webhookRaw = flag(args, 'webhook') ?? (process.env.GASLESS_WEBHOOK_URL || undefined);
  const webhook = webhookRaw ? parseWebhookUrl(webhookRaw) : undefined;
  const topUp = parseTopUp(args);
  if (topUp && !topUp.dryRun && roleKey('SPONSOR_OWNER').address !== getAddress(d.owner)) {
    throw new Error('SPONSOR_OWNER_PRIVATE_KEY is not the owner recorded in the deployment');
  }
  const accounts: WatchedAccount[] = [
    ...Object.entries(d.accounts).map(([role, a]) => ({ label: role.replace('ACCOUNT_', ''), address: a.address })),
    ...parseAccounts(flag(args, 'accounts')),
  ];
  const opts: WatchOptions = {
    sponsor: d.sponsor,
    warnBelowWei: warnBelow === undefined ? undefined : parsePhrs('--warn-below', warnBelow),
    topUp,
    alerts: webhook !== undefined,
  };
  const io = deps(d.sponsor, getAddress(d.owner), accounts, webhook);

  if (args.flags.once === true) {
    const { assessment } = await runRound(io, opts, INITIAL_STATE);
    process.exitCode = ONCE_EXIT_CODES[assessment.level];
    return;
  }

  console.log(`Watching ${d.sponsor} every ${intervalSeconds} s (Ctrl-C to stop).`);
  let state: WatchState = INITIAL_STATE;
  for (;;) {
    try {
      state = (await runRound(io, opts, state)).state;
    } catch (err) {
      console.log(`${new Date().toISOString()} round failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(intervalSeconds * 1000);
  }
}
