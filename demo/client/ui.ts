/// <reference lib="dom" />
// DOM helpers for the demo page. Text goes in with textContent only; nothing is parsed as HTML.
import { formatEther, type Address, type Hex } from 'viem';

export type StepId = 'wallet' | 'activate' | 'quota' | 'grant' | 'voucher' | 'sign' | 'mine';
type StepState = 'waiting' | 'working' | 'done' | 'failed';
const STATE_TEXT: Record<StepState, string> = {
  waiting: 'Waiting',
  working: 'Working…',
  done: 'Done',
  failed: 'Failed',
};

export function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node;
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as { ok: boolean; data?: T; error?: string } | null;
  if (!json?.ok) throw new Error(json?.error ?? `The server answered HTTP ${res.status}.`);
  return json.data as T;
}

export function link(href: string, text: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.textContent = text;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

export function setStep(id: StepId, state: StepState, ...detail: (string | Node)[]): void {
  const li = el(`step-${id}`);
  li.dataset.state = state;
  const status = li.querySelector('.state');
  if (status) status.textContent = STATE_TEXT[state];
  const box = li.querySelector('.detail');
  if (box && detail.length > 0) box.replaceChildren(...detail);
}

export function announce(text: string): void {
  el('status').textContent = text;
}

export const short = (hex: string): string => `${hex.slice(0, 10)}…${hex.slice(-6)}`;
export const phrs = (wei: string | bigint): string => `${formatEther(BigInt(wei))} PHRS`;

export interface Report {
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

export function showReport(r: Report, explorer: string, sponsor: Address, sender: Address, holder: Address): void {
  el('report-summary').textContent =
    r.paidBy === 'payer vault'
      ? 'The sponsor’s vault paid the gas. The sending wallet paid nothing.'
      : `Paid by: ${r.paidBy}.`;
  const rows = [
    row('Sending wallet paid', phrs(r.senderPaidWei)),
    row('Sending wallet balance', `${r.senderBalanceBefore} wei before, ${r.senderBalanceAfter} wei after`),
    row('Vault paid', `${phrs(r.vaultPaidWei)} (${r.gasUsed} gas × 1 gwei)`),
    row('Vault balance', `${phrs(r.vaultBefore ?? '0')} → ${phrs(r.vaultAfter ?? '0')}`),
    row('Vault drop matches the block’s sponsored fees', r.settlementMatches ? 'Yes' : 'No'),
    row('Transaction', link(`${explorer}/tx/${r.hash}`, short(r.hash))),
    row('Sending wallet', link(`${explorer}/address/${sender}`, short(sender))),
  ];
  if (holder !== sender)
    rows.push(row('Quota charged to (main wallet)', link(`${explorer}/address/${holder}`, short(holder))));
  rows.push(row('Sponsor', link(`${explorer}/address/${sponsor}`, short(sponsor))));
  el('report-rows').replaceChildren(...rows);
  el('report').hidden = false;
  el('report-heading').focus();
}
