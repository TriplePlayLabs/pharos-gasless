/// <reference lib="dom" />
// Browser side of the demo. Keys are made here, kept in sessionStorage and never sent anywhere: the server
// sees addresses, signatures over messages it can check, and the 0x53 transaction signed here.
// Plain mode: one new wallet proves it holds its key, gets a quota and sends ping(1) through the sponsor.
// Session mode: a main wallet (the browser's extension, or a second new wallet) signs a limited grant once;
// a session key sends forwarder.execute(...) and the sponsor charges the main wallet's quota.
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import { signSponsoredTx, type SponsoredTxFields } from '../../cli/lib/tx53.ts';
import { activationMessage } from '../lib/proof.ts';
import { announce, api, el, link, phrs, setStep, short, showReport, type Report, type StepId } from './ui.ts';
import { burnerSigner, extensionSigner, hasExtension, storedKey, type Signer, type TypedData } from './wallet.ts';

const SENDER_STORAGE = 'gasless-demo-burner';
const MAIN_STORAGE = 'gasless-demo-main';

interface Config {
  readonly chainId: number;
  readonly sponsor: Address;
  readonly counter: Address;
  readonly forwarder?: Address;
  readonly sessionCounter?: Address;
  readonly policy: string;
  readonly explorer: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly modes: readonly string[];
  readonly quota: { readonly txLimit: number; readonly budgetWei: string };
}

const PING_SELECTOR = '0x773acdef'; // ping(uint256)
const MAX_GRANT_SECONDS = 15 * 60;

interface Flow {
  readonly cfg: Config;
  readonly mode: 'plain' | 'session';
  readonly senderKey: Hex;
  readonly sender: Signer;
  readonly holder: Signer;
}

function fieldsFrom(json: Record<string, unknown>, flow: Flow): SponsoredTxFields {
  const str = (k: string): string => {
    const v = json[k];
    if (typeof v !== 'string') throw new Error(`The server sent no ${k}.`);
    return v;
  };
  const [to, payer, data, payerData] = [str('to'), str('payer'), str('data'), str('payerData')];
  if (!isAddress(to) || !isAddress(payer) || !isHex(data) || !isHex(payerData)) {
    throw new Error('The server sent malformed transaction fields.');
  }
  // Sign only what the page expects: the demo call, paid by the sponsor, on this chain, with no value.
  const target = flow.mode === 'session' ? flow.cfg.forwarder : flow.cfg.counter;
  if (getAddress(to) !== target || getAddress(payer) !== flow.cfg.sponsor || BigInt(str('value')) !== 0n) {
    throw new Error('The server asked to sign something other than the demo call.');
  }
  if (BigInt(str('chainId')) !== BigInt(flow.cfg.chainId)) throw new Error('The server named the wrong chain.');
  return {
    chainId: BigInt(flow.cfg.chainId),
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

const bigOr = (v: unknown, fallback: bigint): bigint => {
  try {
    return typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * The grant must name this main wallet, this session key, the demo counter's ping only, one transaction,
 * a short expiry and a fee cap within the demo quota. Anything else is refused before the wallet opens.
 */
function checkGrant(td: TypedData, flow: Flow): void {
  const m = td.message;
  const same = (a: unknown, b: Address | undefined): boolean =>
    typeof a === 'string' && isAddress(a) && b !== undefined && getAddress(a) === b;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const validUntil = bigOr(m.validUntil, 0n);
  const maxFeeWei = bigOr(m.maxFeeWei, -1n);
  const selectors = m.selectors;
  const ok =
    same(m.account, flow.holder.address) &&
    same(m.sessionKey, flow.sender.address) &&
    same(m.target, flow.cfg.sessionCounter) &&
    same(td.domain.verifyingContract, flow.cfg.forwarder) &&
    Number(td.domain.chainId) === flow.cfg.chainId &&
    Number(m.maxTxs) === 1 &&
    Array.isArray(selectors) &&
    selectors.length === 1 &&
    String(selectors[0]).toLowerCase() === PING_SELECTOR &&
    validUntil > now &&
    validUntil <= now + BigInt(MAX_GRANT_SECONDS) &&
    maxFeeWei >= 0n &&
    maxFeeWei <= BigInt(flow.cfg.quota.budgetWei);
  if (!ok) throw new Error('The server offered a grant that is not the demo grant; nothing was signed.');
}

async function activate(flow: Flow): Promise<void> {
  setStep('activate', 'working');
  setStep('quota', 'working');
  announce('Proving you hold the wallet, then activating it and reserving its quota…');
  const issuedAt = Math.floor(Date.now() / 1000);
  const domain = location.host;
  const request = {
    domain,
    holder: flow.holder.address,
    sender: flow.sender.address,
    chainId: flow.cfg.chainId,
    issuedAt,
  };
  const message = activationMessage(request);
  const proof = await flow.holder.signMessage(message);
  // In session mode the session key proves itself too, over the same message naming the main wallet.
  const senderProof = flow.mode === 'session' ? await flow.sender.signMessage(message) : undefined;
  const act = await api<{ activationTx: Hex | null; quotaTx: Hex; quota: { txLimit: number; budgetWei: string } }>(
    '/api/activate',
    {
      mode: flow.mode,
      address: flow.sender.address,
      account: flow.holder.address,
      domain,
      issuedAt,
      proof,
      ...(senderProof ? { senderProof } : {}),
    },
  );
  setStep(
    'activate',
    'done',
    ...(act.activationTx
      ? ['The funder sent 1 wei, so the account exists. ', link(`${flow.cfg.explorer}/tx/${act.activationTx}`, 'View')]
      : ['The account already existed.']),
  );
  setStep(
    'quota',
    'done',
    `${act.quota.txLimit} transaction, ${phrs(act.quota.budgetWei)} reserved for ${short(flow.holder.address)}. `,
    link(`${flow.cfg.explorer}/tx/${act.quotaTx}`, 'View'),
  );
}

async function signGrant(flow: Flow): Promise<Hex> {
  setStep('grant', 'working');
  announce(flow.holder.kind === 'extension' ? 'Sign the grant in your wallet (no gas)…' : 'Signing the grant…');
  const { typedData } = await api<{ typedData: TypedData }>('/api/grant', { address: flow.sender.address });
  checkGrant(typedData, flow);
  const signature = await flow.holder.signTypedData(typedData);
  setStep('grant', 'done', `Session key ${short(flow.sender.address)} may call ping once, for 10 minutes.`);
  return signature;
}

async function sendAndReport(flow: Flow, grantSignature: Hex | undefined, step: (s: StepId) => void): Promise<void> {
  step('voucher');
  setStep('voucher', 'working');
  const v = await api<{ voucher: { expiry: string }; fields: Record<string, unknown> }>('/api/voucher', {
    address: flow.sender.address,
    ...(grantSignature ? { signature: grantSignature } : {}),
  });
  const fields = fieldsFrom(v.fields, flow);
  const expires = new Date(Number(v.voucher.expiry) * 1000).toLocaleTimeString();
  const scope = flow.cfg.policy === 'v1' ? 'for ping only' : 'for this exact call, gas limit and fee';
  setStep('voucher', 'done', `Single-use, ${scope}; valid until ${expires}.`);

  step('sign');
  setStep('sign', 'working');
  const signed = await signSponsoredTx(fields, flow.senderKey);
  if (signed.sender !== flow.sender.address) throw new Error('The signature does not match the sending wallet.');
  setStep(
    'sign',
    'done',
    `Type 0x53, gas limit ${fields.gasLimit}, payer ${short(fields.payer)}. Hash ${short(signed.hash)}.`,
  );

  step('mine');
  setStep('mine', 'working');
  announce('Sending the transaction and waiting for its block…');
  const sent = await api<{ hash: Hex; status: string; block: string }>('/api/send', { raw: signed.raw });
  if (sent.hash.toLowerCase() !== signed.hash.toLowerCase()) throw new Error('The node returned a different hash.');
  const explorerTx = link(`${flow.cfg.explorer}/tx/${sent.hash}`, 'View');
  setStep('mine', sent.status === 'success' ? 'done' : 'failed', `Block ${sent.block}, ${sent.status}. `, explorerTx);

  announce('Checking who paid…');
  const report = await api<Report>(`/api/report?hash=${sent.hash}`);
  showReport(report, flow.cfg.explorer, flow.cfg.sponsor, flow.sender.address, flow.holder.address);
  announce('Done. The fee report is below.');
}

async function run(cfg: Config, senderKey: Hex, useSession: boolean): Promise<void> {
  let current: StepId = 'activate';
  try {
    const sender = burnerSigner(senderKey);
    let holder = sender;
    if (useSession) holder = hasExtension() ? await extensionSigner() : burnerSigner(storedKey(MAIN_STORAGE));
    const flow: Flow = { cfg, mode: useSession ? 'session' : 'plain', senderKey, sender, holder };
    await activate(flow);
    current = 'grant';
    const signature = useSession ? await signGrant(flow) : undefined;
    await sendAndReport(flow, signature, (s) => (current = s));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStep(current, 'failed', message);
    if (current === 'activate') setStep('quota', 'waiting');
    announce(`Stopped: ${message}`);
  }
}

function showAvailability(cfg: Config, button: HTMLButtonElement): void {
  if (cfg.available) {
    button.disabled = false;
    return;
  }
  const notice = el('availability');
  notice.textContent = cfg.unavailableReason ?? 'The demo is not taking new transactions right now.';
  notice.hidden = false;
  announce('The demo is paused. Nothing will be sent.');
}

async function start(): Promise<void> {
  const cfg = await api<Config>('/api/config');
  const senderKey = storedKey(SENDER_STORAGE);
  el('burner').textContent = burnerSigner(senderKey).address;
  setStep('wallet', 'done', 'Made in this browser. Its key stays here; the server only sees the address.');
  const sessionBox = el('use-session') as HTMLInputElement;
  if (cfg.modes.includes('session')) el('session-options').hidden = false;
  sessionBox.addEventListener('change', () => {
    el('step-grant').hidden = !sessionBox.checked;
  });
  const button = el('run') as HTMLButtonElement;
  showAvailability(cfg, button);
  button.addEventListener('click', () => {
    button.disabled = true;
    sessionBox.disabled = true;
    void run(cfg, senderKey, sessionBox.checked);
  });
  el('reset').addEventListener('click', () => {
    sessionStorage.removeItem(SENDER_STORAGE);
    sessionStorage.removeItem(MAIN_STORAGE);
    location.reload();
  });
}

start().catch((err: unknown) =>
  announce(`The demo could not start: ${err instanceof Error ? err.message : String(err)}`),
);
