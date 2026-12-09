/// <reference lib="dom" />
// Browser side of the demo. The burner key is made here, kept in sessionStorage and never sent anywhere:
// the server only ever sees the burner's address and the 0x53 transaction signed with it.
import { formatEther, getAddress, isAddress, isHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { signSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';

const STORAGE_KEY = 'gasless-demo-burner';
type StepId = 'wallet' | 'activate' | 'quota' | 'voucher' | 'sign' | 'mine';
type StepState = 'waiting' | 'working' | 'done' | 'failed';
const STATE_TEXT: Record<StepState, string> = {
  waiting: 'Waiting',
  working: 'Working…',
  done: 'Done',
  failed: 'Failed',
};

interface Config {
  readonly chainId: number;
  readonly sponsor: Address;
  readonly counter: Address;
  readonly explorer: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly modes: readonly string[];
}

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as { ok: boolean; data?: T; error?: string } | null;
  if (!json?.ok) throw new Error(json?.error ?? `The server answered HTTP ${res.status}.`);
  return json.data as T;
}

function burnerKey(): Hex {
  const stored = sessionStorage.getItem(STORAGE_KEY);
  if (stored && isHex(stored) && stored.length === 66) return stored;
  const key = generatePrivateKey();
  sessionStorage.setItem(STORAGE_KEY, key);
  return key;
}

function link(href: string, text: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.textContent = text;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function setStep(id: StepId, state: StepState, ...detail: (string | Node)[]): void {
  const li = el(`step-${id}`);
  li.dataset.state = state;
  const status = li.querySelector('.state');
  if (status) status.textContent = STATE_TEXT[state];
  const box = li.querySelector('.detail');
  if (box && detail.length > 0) box.replaceChildren(...detail);
}

function announce(text: string): void {
  el('status').textContent = text;
}

const short = (hex: string): string => `${hex.slice(0, 10)}…${hex.slice(-6)}`;
const phrs = (wei: string | bigint): string => `${formatEther(BigInt(wei))} PHRS`;

function fieldsFrom(json: Record<string, unknown>, cfg: Config): SponsoredTxFields {
  const str = (k: string): string => {
    const v = json[k];
    if (typeof v !== 'string') throw new Error(`The server sent no ${k}.`);
    return v;
  };
  const to = str('to');
  const payer = str('payer');
  const data = str('data');
  const payerData = str('payerData');
  if (!isAddress(to) || !isAddress(payer) || !isHex(data) || !isHex(payerData)) {
    throw new Error('The server sent malformed transaction fields.');
  }
  // Sign only what the page expects: the demo counter, paid by the sponsor, on this chain, with no value.
  if (getAddress(to) !== cfg.counter || getAddress(payer) !== cfg.sponsor || BigInt(str('value')) !== 0n) {
    throw new Error('The server asked to sign something other than the demo call.');
  }
  if (BigInt(str('chainId')) !== BigInt(cfg.chainId)) throw new Error('The server named the wrong chain.');
  return {
    chainId: BigInt(cfg.chainId),
    nonce: BigInt(str('nonce')),
    maxPriorityFeePerGas: BigInt(str('maxPriorityFeePerGas')),
    maxFeePerGas: BigInt(str('maxFeePerGas')),
    gasLimit: BigInt(str('gasLimit')),
    to: getAddress(to),
    value: 0n,
    data,
    accessList: [],
    payer: getAddress(payer),
    payerData,
  };
}

interface Report {
  readonly hash: Hex;
  readonly block: string;
  readonly status: string;
  readonly gasUsed: string;
  readonly senderBalanceBefore: string;
  readonly senderBalanceAfter: string;
  readonly senderPaidWei: string;
  readonly vaultPaidWei: string;
  readonly vaultBefore: string | null;
  readonly vaultAfter: string | null;
  readonly settlementMatches: boolean;
  readonly paidBy: string;
}

function row(label: string, ...value: (string | Node)[]): HTMLTableRowElement {
  const tr = document.createElement('tr');
  const th = document.createElement('th');
  th.scope = 'row';
  th.textContent = label;
  const td = document.createElement('td');
  td.append(...value);
  tr.append(th, td);
  return tr;
}

function showReport(r: Report, cfg: Config, burner: Address): void {
  const who =
    r.paidBy === 'payer vault'
      ? 'The sponsor’s vault paid the gas. The new wallet paid nothing.'
      : `Paid by: ${r.paidBy}.`;
  el('report-summary').textContent = who;
  el('report-rows').replaceChildren(
    row('New wallet paid', phrs(r.senderPaidWei)),
    row('New wallet balance', `${r.senderBalanceBefore} wei before, ${r.senderBalanceAfter} wei after`),
    row('Vault paid', `${phrs(r.vaultPaidWei)} (${r.gasUsed} gas × 1 gwei)`),
    row('Vault balance', `${phrs(r.vaultBefore ?? '0')} → ${phrs(r.vaultAfter ?? '0')}`),
    row('Vault drop matches the block’s sponsored fees', r.settlementMatches ? 'Yes' : 'No'),
    row('Transaction', link(`${cfg.explorer}/tx/${r.hash}`, short(r.hash))),
    row('New wallet', link(`${cfg.explorer}/address/${burner}`, short(burner))),
    row('Sponsor', link(`${cfg.explorer}/address/${cfg.sponsor}`, short(cfg.sponsor))),
  );
  el('report').hidden = false;
  el('report-heading').focus();
}

async function run(cfg: Config, key: Hex, burner: Address): Promise<void> {
  let current: StepId = 'activate';
  try {
    setStep('activate', 'working');
    setStep('quota', 'working');
    announce('Activating the new wallet and reserving its quota…');
    const act = await api<{ activationTx: Hex | null; quotaTx: Hex; quota: { txLimit: number; budgetWei: string } }>(
      '/api/activate',
      { address: burner },
    );
    setStep(
      'activate',
      'done',
      ...(act.activationTx
        ? ['The funder sent 1 wei, so the account exists. ', link(`${cfg.explorer}/tx/${act.activationTx}`, 'View')]
        : ['The account already existed.']),
    );
    current = 'quota';
    setStep(
      'quota',
      'done',
      `${act.quota.txLimit} transaction, ${phrs(act.quota.budgetWei)} reserved. `,
      link(`${cfg.explorer}/tx/${act.quotaTx}`, 'View'),
    );

    current = 'voucher';
    setStep('voucher', 'working');
    const v = await api<{ voucher: { bytes: number; expiry: string }; fields: Record<string, unknown> }>(
      '/api/voucher',
      { address: burner, mode: 'plain' },
    );
    const fields = fieldsFrom(v.fields, cfg);
    const expires = new Date(Number(v.voucher.expiry) * 1000).toLocaleTimeString();
    setStep('voucher', 'done', `Single-use, for ping(1) only, valid until ${expires}.`);

    current = 'sign';
    setStep('sign', 'working');
    const signed = await signSponsoredTx(fields, key);
    if (signed.sender !== burner) throw new Error('The signature does not match the new wallet.');
    setStep(
      'sign',
      'done',
      `Type 0x53, gas limit ${fields.gasLimit}, payer ${short(fields.payer)}. Hash ${short(signed.hash)}.`,
    );

    current = 'mine';
    setStep('mine', 'working');
    announce('Sending the transaction and waiting for its block…');
    const sent = await api<{ hash: Hex; status: string; block: string }>('/api/send', { raw: signed.raw });
    if (sent.hash.toLowerCase() !== signed.hash.toLowerCase()) throw new Error('The node returned a different hash.');
    setStep(
      'mine',
      sent.status === 'success' ? 'done' : 'failed',
      `Block ${sent.block}, ${sent.status}. `,
      link(`${cfg.explorer}/tx/${sent.hash}`, 'View'),
    );

    announce('Checking who paid…');
    const report = await api<Report>(`/api/report?hash=${sent.hash}`);
    showReport(report, cfg, burner);
    announce('Done. The fee report is below.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStep(current, 'failed', message);
    if (current === 'activate') setStep('quota', 'waiting');
    announce(`Stopped: ${message}`);
  }
}

async function start(): Promise<void> {
  const cfg = await api<Config>('/api/config');
  const key = burnerKey();
  const burner = privateKeyToAddress(key);
  el('burner').textContent = burner;
  setStep('wallet', 'done', 'Made in this browser. Its key stays here; the server only sees the address.');
  const button = el('run') as HTMLButtonElement;
  if (!cfg.available) {
    const notice = el('availability');
    notice.textContent = cfg.unavailableReason ?? 'The demo is not taking new transactions right now.';
    notice.hidden = false;
    announce('The demo is paused. Nothing will be sent.');
  } else {
    button.disabled = false;
  }
  button.addEventListener('click', () => {
    button.disabled = true;
    void run(cfg, key, burner);
  });
  el('reset').addEventListener('click', () => {
    sessionStorage.removeItem(STORAGE_KEY);
    location.reload();
  });
}

start().catch((err: unknown) =>
  announce(`The demo could not start: ${err instanceof Error ? err.message : String(err)}`),
);
