// pnpm demo — a page where a brand-new wallet makes a sponsored 0x53 call and sees who paid.
// On v2 the server holds the demo funder, quota manager and voucher-issuer keys (from .env locally, from
// Secret Manager on Cloud Run), never the owner key, and refuses to start without them. No key is ever
// sent to the browser or written to a log. It answers only requests whose Host header is localhost or
// listed in DEMO_ALLOWED_HOSTS, and rate-limits every API request before it runs.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseGwei, type Address } from 'viem';

import { ATLANTIC_CHAIN_ID, EXPLORER_URL, ROLES, errorText, hasRole, loadEnv, roleAddress } from '../cli/lib/config.ts';
import { requireDeployment, type Deployment } from '../cli/lib/store.ts';
import { bundleClient } from './lib/bundle.ts';
import { createApi, type ApiRequest, type DemoConfig } from './lib/api.ts';
import { realChain, recentActivations, type ChainSetup } from './lib/chain.ts';
import { createLimits, createRequestLimiter } from './lib/limits.ts';
import type { SessionSetup } from './lib/session.ts';
import { clientAddress, parseSettings, type DemoSettings } from './lib/settings.ts';

const MAX_BODY_BYTES = 16 * 1024;
const SWEEP_INTERVAL_MS = 60_000;
const RECOVERY_INTERVAL_MS = 10 * 60_000;
const MAX_TRACKED_CLIENTS = 10_000;
/** The v1 demo quota; v2 takes it from the quota manager's on-chain configuration (deployment record). */
const V1_QUOTA = { txLimit: 1, budgetWei: 250_000_000_000_000n };
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000',
} as const;

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') as unknown;
}

/** Every address the demo must never activate: contracts, recorded accounts and the role keys it knows. */
function protectedAddresses(d: Deployment): Set<string> {
  const listed: Address[] = [d.sponsor, d.counter, d.otherApp, d.owner, d.issuer];
  listed.push(...Object.values(d.accounts).map((a) => a.address));
  if (d.v2) listed.push(d.v2.sponsor, d.v2.forwarder, d.v2.sessionCounter, d.v2.quotaManager);
  for (const role of ROLES) if (hasRole(role)) listed.push(roleAddress(role));
  return new Set(listed.map((a) => a.toLowerCase()));
}

function setupFor(settings: DemoSettings, d: Deployment): { chain: ChainSetup; session?: SessionSetup } {
  if (settings.policy === 'v1') return { chain: { policy: 'v1', sponsor: d.sponsor, quota: V1_QUOTA } };
  if (!d.v2) throw new Error('DEMO_POLICY=v2 needs a v2 deployment: run pnpm gasless deploy-v2');
  return {
    chain: {
      policy: 'v2',
      sponsor: d.v2.sponsor,
      quota: { txLimit: d.v2.activation.txLimit, budgetWei: BigInt(d.v2.activation.budgetWei) },
      deployedAtBlock: BigInt(d.v2.deployedAtBlock),
    },
    session: { forwarder: d.v2.forwarder, sessionCounter: d.v2.sessionCounter },
  };
}

async function main(): Promise<void> {
  loadEnv();
  const settings = parseSettings(process.env);
  const d = requireDeployment();
  const setup = setupFor(settings, d);
  const cfg: DemoConfig = {
    chainId: ATLANTIC_CHAIN_ID,
    sponsor: setup.chain.sponsor,
    counter: d.counter,
    policy: settings.policy,
    explorer: EXPLORER_URL,
    disabled: settings.disabled,
    minHeadroomWei: settings.minHeadroomWei,
    quota: setup.chain.quota,
    gasLimit: 200_000n,
    maxFeePerGas: parseGwei('1'),
    voucherTtlSeconds: 600,
    activationTtlSeconds: settings.activationTtlSeconds,
    proofDomains: settings.allowedHosts,
    protectedAddresses: protectedAddresses(d),
    publicInfo: setup.session ? { ...setup.session } : {},
  };
  const limits = createLimits(settings, () => Date.now());
  const api = createApi(cfg, realChain(setup.chain), limits, { session: setup.session });
  const takeRequest = createRequestLimiter(
    {
      perClientPerMinute: settings.requestsPerClientPerMinute,
      globalPerMinute: settings.requestsPerMinute,
      maxClients: MAX_TRACKED_CLIENTS,
    },
    () => Date.now(),
  );
  // Expire quotas the manager gave that this process does not track: at boot (lost in a restart) and
  // then every few minutes, as a backstop for anything that slipped past the in-memory bookkeeping.
  const recoverLost = (): void => {
    recentActivations(setup.chain)
      .then((holders) => api.recover(holders))
      .catch((err: unknown) => console.error(`demo recovery: ${errorText(err)}`));
  };
  recoverLost();
  setInterval(recoverLost, RECOVERY_INTERVAL_MS).unref();
  setInterval(() => {
    api.sweep().catch((err: unknown) => console.error(`demo sweep: ${errorText(err)}`));
  }, SWEEP_INTERVAL_MS).unref();
  const [html, css, js] = await Promise.all([
    readFile(here('./public/index.html'), 'utf8'),
    readFile(here('./public/style.css'), 'utf8'),
    bundleClient(),
  ]);
  const statics: Record<string, readonly [string, string]> = {
    '/': ['text/html; charset=utf-8', html],
    '/style.css': ['text/css; charset=utf-8', css],
    '/app.js': ['text/javascript; charset=utf-8', js],
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://demo.invalid');
      // Liveness for Cloud Run; answered for any Host and without touching the chain.
      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, data: { status: 'up' } });
      if (!settings.allowedHosts.has((req.headers.host ?? '').toLowerCase())) {
        return sendJson(res, 421, { ok: false, error: 'Wrong host.' });
      }
      const file = statics[url.pathname];
      if (req.method === 'GET' && file) return send(res, 200, file[0], file[1]);
      if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'Not found.' });
      // Rate limits run before the body is read and before any route touches the chain.
      const forwarded = req.headers['x-forwarded-for'];
      const client = clientAddress(
        req.socket.remoteAddress,
        Array.isArray(forwarded) ? forwarded.join(',') : forwarded,
        settings.trustedProxyHops,
      );
      const verdict = takeRequest(client);
      if (!verdict.ok) return sendJson(res, 429, { ok: false, error: verdict.reason });
      let body: unknown = null;
      if (req.method === 'POST') {
        // A JSON content type keeps cross-site HTML forms from posting here.
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'Send application/json.' });
        }
        try {
          body = await readBody(req);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'The request body is not valid JSON (16 KB at most).' });
        }
      }
      const apiReq: ApiRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body,
        client,
      };
      const out = await api.handle(apiReq);
      sendJson(res, out.status, out.body);
    })().catch((err: unknown) => {
      console.error(`demo server: ${errorText(err)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Server error.' });
    });
  });
  server.listen(settings.port, settings.host, () => {
    const state = settings.disabled ? ' (paused by DEMO_DISABLED)' : '';
    console.log(
      `Gasless demo (${settings.policy}) on http://localhost:${settings.port}${state}; sponsor ${cfg.sponsor}, Atlantic testnet`,
    );
  });
}

main().catch((err: unknown) => {
  console.error(`demo: ${errorText(err)}`);
  process.exitCode = 1;
});
