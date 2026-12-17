// Activation: on Atlantic a sender must exist in state before the node admits its 0x53 transactions.
// A missing account is rejected with "errcode: 80004, errmsg: INVALID_ACCOUNT_ADDRESS"; receiving any
// PHRS creates it (nonce 0 is fine). eth_getProof's Pharos-specific `isExist` field reports it.
import { hexToBigInt, type Address, type Hex } from 'viem';

import { roleAddress, roleKey, type Role } from './config.ts';
import { rpc } from './rpc.ts';
import { ProofSchema, parseRpc } from './rpcSchemas.ts';
import { phrs, sendNormal } from './send.ts';

export interface AccountState {
  readonly address: Address;
  readonly exists: boolean;
  readonly nonce: bigint;
  readonly balanceWei: bigint;
}

export async function accountState(address: Address): Promise<AccountState> {
  const proof = parseRpc(ProofSchema, await rpc<unknown>('eth_getProof', [address, [], 'latest']), 'eth_getProof');
  const nonce = hexToBigInt(proof.nonce);
  const balanceWei = hexToBigInt(proof.balance);
  // Fall back to nonce/balance if a node does not report isExist.
  const exists = proof.isExist ?? (nonce > 0n || balanceWei > 0n);
  return { address, exists, nonce, balanceWei };
}

/** Makes sure `role` exists and holds at least `minWei`, topping it up from the funder. */
export async function ensureFunded(
  role: Role,
  minWei: bigint,
  maxFeePerGas?: bigint,
): Promise<{ state: AccountState; fundingTx?: Hex }> {
  const address = roleAddress(role);
  const state = await accountState(address);
  if (state.exists && state.balanceWei >= minWei) return { state };
  const amount = minWei - state.balanceWei;
  const { hash, receipt } = await sendNormal(roleKey('FUNDER'), {
    to: address,
    value: amount,
    gas: 21_000n,
    maxFeePerGas,
  });
  if (receipt.status !== 'success') throw new Error(`funding ${role} failed in ${hash}`);
  console.log(`  funded ${role} ${address} with ${phrs(amount)} (${hash})`);
  return { state: await accountState(address), fundingTx: hash };
}
