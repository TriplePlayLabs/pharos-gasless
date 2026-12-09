// Confirmation before any command sends PHRS: the recipient and amount are always printed first.
import { createInterface } from 'node:readline/promises';

/** Proceeds with --yes; otherwise asks on a terminal; refuses when nobody can answer. */
export async function confirmTransfer(summary: string, yes: boolean): Promise<void> {
  console.log(summary);
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error('not confirmed: pass --yes to send without a prompt');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('Send it? [y/N] ')).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') throw new Error('not confirmed; nothing was sent');
  } finally {
    rl.close();
  }
}
