// pnpm gasless watch [--interval S] [--warn-below PHRS] [--webhook URL] [--accounts 0x…,0x…]
//                     [--top-up PHRS --max-total PHRS [--max-daily PHRS] [--dry-run | --yes]] [--once]
import { encodeFunctionData, getAddress, isAddress, type Hex } from 'viem';

import { quotaGuardAbi } from '../lib/abi.ts';
import { errorText, loadEnv } from '../lib/config.ts';
import { broadcastNormal, waitForReceipt } from '../lib/send.ts';
import { flag, ownerKeyFor, requireDeployment, type Args, type Deployment } from '../lib/store.ts';
import { DEFAULT_LEDGER_FILE, fileLedger } from '../lib/topupLedger.ts';
import { readVault, type WatchedAccount } from '../lib/vaultReads.ts';
import {
  DAILY_TOP_UP_CEILING_WEI,
  parseInterval,
  parsePhrs,
  parseWebhookUrl,
  phrs,
  type AlertPayload,
  type Level,
  type TopUpConfig,
} from '../lib/watch.ts';
import { INITIAL_STATE, runRound, type WatchDeps, type WatchOptions, type WatchState } from '../lib/watchRound.ts';
import { assertPublicTarget } from '../lib/webhook.ts';

const WEBHOOK_TIMEOUT_MS = 10_000;

/** Exit codes of `--once`: 0 ok, 2 below the threshold, 3 the node refuses the vault. 1 is an error. */
export const ONCE_EXIT_CODES: Readonly<Record<Level, number>> = { ok: 0, warn: 2, critical: 3 };

export function parseTopUp(args: Args): TopUpConfig | undefined {
  const amount = flag(args, 'top-up');
  const maxTotal = flag(args, 'max-total');
  if (amount === undefined && maxTotal === undefined) {
    if (args.flags['top-up'] === true) throw new Error('--top-up needs an amount in PHRS');
    return undefined;
  }
  if (amount === undefined || maxTotal === undefined) throw new Error('--top-up and --max-total go together');
  const amountWei = parsePhrs('--top-up', amount);
  const maxTotalWei = parsePhrs('--max-total', maxTotal);
  const daily = flag(args, 'max-daily');
  const maxDailyWei = daily === undefined ? maxTotalWei : parsePhrs('--max-daily', daily);
  if (amountWei > maxTotalWei) throw new Error('--top-up must not exceed --max-total');
  if (maxDailyWei > DAILY_TOP_UP_CEILING_WEI) {
    throw new Error(`--max-daily must not exceed ${phrs(DAILY_TOP_UP_CEILING_WEI)}`);
  }
  const dryRun = args.flags['dry-run'] === true;
  if (!dryRun && args.flags.yes !== true) {
    throw new Error('top-ups send PHRS from the owner: pass --yes to confirm, or --dry-run to only report');
  }
  return { amountWei, maxTotalWei, maxDailyWei, dryRun };
}

function parseAccounts(raw: string | undefined): WatchedAccount[] {
  if (!raw) return [];
  return raw.split(',').map((s) => {
    if (!isAddress(s.trim())) throw new Error(`--accounts: ${s} is not an address`);
    const address = getAddress(s.trim());
    return { label: `${address.slice(0, 6)}…${address.slice(-4)}`, address };
  });
}

/** GASLESS_WEBHOOK_URL wins over --webhook, so a URL with a token need not appear in the process list. */
function webhookFrom(args: Args): URL | undefined {
  const fromEnv = process.env.GASLESS_WEBHOOK_URL || undefined;
  const fromFlag = flag(args, 'webhook');
  if (fromEnv && fromFlag) console.log('Note: GASLESS_WEBHOOK_URL is set, so --webhook is ignored.');
  const raw = fromEnv ?? fromFlag;
  return raw ? parseWebhookUrl(raw) : undefined;
}

async function postJson(url: URL, payload: AlertPayload): Promise<void> {
  await assertPublicTarget(url);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}

function deps(d: Deployment, accounts: readonly WatchedAccount[], live: boolean, webhook?: URL): WatchDeps {
  const owner = live ? ownerKeyFor(d) : undefined;
  return {
    read: () => readVault(d.sponsor, d.owner, accounts),
    broadcastFundVault: (amountWei: bigint): Promise<Hex> => {
      if (!owner) throw new Error('top-ups are off');
      const data = encodeFunctionData({ abi: quotaGuardAbi, functionName: 'fundVault' });
      return broadcastNormal(owner, { to: d.sponsor, data, value: amountWei });
    },
    waitForReceipt: async (hash) => (await waitForReceipt(hash))?.status ?? 'timeout',
    ledger: fileLedger(DEFAULT_LEDGER_FILE, () => Date.now()),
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
  const webhook = webhookFrom(args);
  const topUp = parseTopUp(args);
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
  const io = deps(d, accounts, Boolean(topUp && !topUp.dryRun), webhook);
  if (topUp) {
    console.log(
      `${topUp.dryRun ? 'Dry run: would top up' : 'Tops up'} the vault of sponsor ${d.sponsor} by ${phrs(topUp.amountWei)} ` +
        `when below the threshold; at most ${phrs(topUp.maxTotalWei)} this run and ${phrs(topUp.maxDailyWei)} per UTC day ` +
        `(${phrs(io.ledger.today())} sent today, ledger ${DEFAULT_LEDGER_FILE}).`,
    );
  }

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
      console.log(`${new Date().toISOString()} round failed: ${errorText(err)}`);
    }
    await sleep(intervalSeconds * 1000);
  }
}
