// pnpm demo — a page where a brand-new wallet makes a sponsored 0x53 call and sees who paid.
// The server holds the funder, owner and voucher-issuer keys (from .env locally, from Secret Manager on
// Cloud Run) and refuses to start without them. No key is ever sent to the browser or written to a log.
// It answers only requests whose Host header is localhost or listed in DEMO_ALLOWED_HOSTS.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseEther, parseGwei } from 'viem';

import { ATLANTIC_CHAIN_ID, EXPLORER_URL, loadEnv } from '../cli/lib/config.ts';
import { requireDeployment } from '../cli/lib/store.ts';
import { bundleClient } from './lib/bundle.ts';
import { createApi, type ApiRequest, type CallPreparer, type DemoConfig } from './lib/api.ts';
import { pingCall } from './lib/calls.ts';
import { realChain } from './lib/chain.ts';
import { createLimits } from './lib/limits.ts';
import { clientAddress, parseSettings } from './lib/settings.ts';

const MAX_BODY_BYTES = 16 * 1024;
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

async function main(): Promise<void> {
  loadEnv();
  const settings = parseSettings(process.env);
  const d = requireDeployment();
  const cfg: DemoConfig = {
    chainId: ATLANTIC_CHAIN_ID,
    sponsor: d.sponsor,
    explorer: EXPLORER_URL,
    disabled: settings.disabled,
    minHeadroomWei: settings.minHeadroomWei,
    quota: { txLimit: 1, budgetWei: parseEther('0.00025') },
    gasLimit: 200_000n,
    maxFeePerGas: parseGwei('1'),
    voucherTtlSeconds: 600,
    publicInfo: { counter: d.counter },
  };
  const preparers: Record<string, CallPreparer> = {
    plain: async () => ({ to: d.counter, data: pingCall() }),
  };
  const limits = createLimits(settings, () => Date.now());
  const api = createApi(cfg, realChain(d.sponsor), limits, preparers);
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
      const forwarded = req.headers['x-forwarded-for'];
      const apiReq: ApiRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body,
        client: clientAddress(
          req.socket.remoteAddress,
          Array.isArray(forwarded) ? forwarded.join(',') : forwarded,
          settings.trustedProxyHops,
        ),
      };
      const out = await api(apiReq);
      sendJson(res, out.status, out.body);
    })().catch((err: unknown) => {
      console.error(`demo server: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Server error.' });
    });
  });
  server.listen(settings.port, settings.host, () => {
    const state = settings.disabled ? ' (paused by DEMO_DISABLED)' : '';
    console.log(`Gasless demo on http://localhost:${settings.port}${state}; sponsor ${d.sponsor}, Atlantic testnet`);
  });
}

main().catch((err: unknown) => {
  console.error(`demo: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
