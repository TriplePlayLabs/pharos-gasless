// keys, status and fund.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { accountState, ensureFunded } from '../lib/accounts.ts';
import { confirmTransfer } from '../lib/confirm.ts';
import { quotaGuardAbi } from '../lib/abi.ts';
import { ROLES, addressUrl, hasRole, loadEnv, roleAddress, type Role } from '../lib/config.ts';
import { client } from '../lib/rpc.ts';
import { phrs, vaultState } from '../lib/send.ts';
import { loadDeployment } from '../lib/store.ts';

/** Sets `NAME=value` in the .env text: fills an empty `NAME=` line, or appends one. */
function setEnvLine(text: string, name: string, value: string): string {
  const line = new RegExp(`^${name}=[ \\t]*$`, 'm');
  if (line.test(text)) return text.replace(line, `${name}=${value}`);
  return `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${name}=${value}\n`;
}

/** Adds a key for every role that has none. Keys go straight into .env and are never printed. */
export function keysCommand(): void {
  loadEnv();
  let text = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
  for (const role of ROLES) {
    if (role === 'FUNDER' || hasRole(role)) continue;
    const key = generatePrivateKey();
    text = setEnvLine(setEnvLine(text, `${role}_PRIVATE_KEY`, key), `${role}_ADDRESS`, privateKeyToAddress(key));
    console.log(`created ${role.padEnd(13)} ${privateKeyToAddress(key)}`);
  }
  writeFileSync('.env', text, { mode: 0o600 });
  // `mode` applies only when the file is created; tighten an existing .env too.
  chmodSync('.env', 0o600);
  if (!hasRole('FUNDER')) {
    console.log('Set FUNDER_PRIVATE_KEY in .env to a key holding Atlantic PHRS; it funds the other roles.');
  }
}

/** Activation, nonce and balance for every role, plus the sponsor's vault and quotas when deployed. */
export async function statusCommand(): Promise<void> {
  console.log('role           address                                     exists  nonce  balance');
  for (const role of ROLES) {
    if (!hasRole(role)) continue;
    const s = await accountState(roleAddress(role));
    console.log(
      `${role.padEnd(14)} ${s.address}  ${String(s.exists).padEnd(6)}  ${String(s.nonce).padEnd(5)}  ${phrs(s.balanceWei)}`,
    );
  }
  console.log('\nActivated = the account exists in state (any PHRS received). Missing accounts get errcode 80004.');
  const d = loadDeployment();
  if (!d) return;
  const v = await vaultState(d.sponsor);
  console.log(`\nQuotaGuardSponsor ${d.sponsor}  ${addressUrl(d.sponsor)}`);
  console.log(
    `  vault locked ${phrs(v.lockedWei)}, max gas price ${v.maxGasPriceWei} wei, pending ${phrs(v.pendingWithdrawalWei)}`,
  );
  console.log(
    `  water level ${phrs(v.waterLevelWei)}; ${v.shortfallWei === 0n ? 'funded' : `short by ${phrs(v.shortfallWei)}`}`,
  );
  for (const role of ['ACCOUNT_A', 'ACCOUNT_B', 'ACCOUNT_C'] as const) {
    const a = await client().readContract({
      address: d.sponsor,
      abi: quotaGuardAbi,
      functionName: 'accountOf',
      args: [roleAddress(role)],
    });
    console.log(
      `  ${role}: tx ${a.txUsed}/${a.txLimit}, spent ${phrs(a.spentWei)} of ${phrs(a.budgetWei)}, last ${a.lastSponsoredAt}`,
    );
  }
}

export async function fundCommand(roles: readonly string[], amount: string, yes: boolean): Promise<void> {
  if (!/^\d+(\.\d{1,18})?$/.test(amount)) throw new Error('--amount must be a PHRS amount such as 0.003');
  const wei = parseEther(amount);
  for (const r of roles) {
    if (!(ROLES as readonly string[]).includes(r)) throw new Error(`unknown role ${r}; use one of ${ROLES.join(', ')}`);
  }
  const targets = roles.map((r) => `${r} ${roleAddress(r as Role)}`).join(', ');
  await confirmTransfer(`fund: the funder tops up ${targets} to at least ${amount} PHRS each.`, yes);
  for (const r of roles) await ensureFunded(r as Role, wei);
}
