// Who paid for a transaction? Reconciles the receipt with the sender's balance and the payer's
// SponsorRegistry vault one block before and at the transaction's block.
import { getAddress, hexToBigInt, type Address, type Hex } from 'viem';
import type { z } from 'zod';

import { registryAbi } from './abi.ts';
import { SPONSOR_REGISTRY, txUrl } from './config.ts';
import { client, rpc } from './rpc.ts';
import { MAX_BLOCK_TXS_INSPECTED, RawBlockSchema, RawReceiptSchema, RawTxSchema, parseRpc } from './rpcSchemas.ts';

type RawTx = z.infer<typeof RawTxSchema>;

/** At most this many sponsored transactions of one payer in a block are reconciled (4 RPC reads each). */
export const MAX_SPONSORED_TXS_RECONCILED = 25;

export interface Attribution {
  readonly hash: Hex;
  readonly explorer: string;
  readonly type: string;
  readonly block: string;
  readonly status: 'success' | 'reverted';
  readonly sender: Address;
  readonly designatedPayer: Address | null;
  readonly gasLimit: string;
  readonly gasUsed: string;
  readonly effectiveGasPrice: string;
  readonly feeWei: string;
  readonly valueWei: string;
  readonly senderBalanceBefore: string;
  readonly senderBalanceAfter: string;
  readonly senderDeltaWei: string;
  readonly senderFeeChargedWei: string;
  readonly vault: null | {
    readonly lockedBefore: string;
    readonly lockedAfter: string;
    readonly deltaWei: string;
    readonly sponsoredFeesInBlockWei: string;
    readonly sponsoredTxsInBlock: number;
    readonly otherVaultWritesInBlock: number;
    readonly settlementMatches: boolean;
  };
  readonly paidBy: 'payer vault' | 'sender' | 'unclear';
  readonly logs: number;
  readonly explanation: string;
}

const big = (h: Hex | undefined | null): bigint => (h ? hexToBigInt(h) : 0n);

async function receiptOf(hash: Hex) {
  const raw = await rpc<unknown>('eth_getTransactionReceipt', [hash]);
  if (!raw) throw new Error(`no receipt for ${hash}`);
  return parseRpc(RawReceiptSchema, raw, 'receipt');
}

async function sponsoredFeesInBlock(
  block: bigint,
  payer: Address,
): Promise<{ total: bigint; count: number; lockWrites: number }> {
  const raw = parseRpc(
    RawBlockSchema,
    await rpc<unknown>('eth_getBlockByNumber', [`0x${block.toString(16)}`, true]),
    `block ${block} (at most ${MAX_BLOCK_TXS_INSPECTED} transactions)`,
  );
  let total = 0n;
  let count = 0;
  let lockWrites = 0;
  let inspected = 0;
  for (const tx of raw.transactions as readonly RawTx[]) {
    if (tx.to && getAddress(tx.to) === SPONSOR_REGISTRY) lockWrites++;
    if (tx.type !== '0x53' || !tx.payer || getAddress(tx.payer) !== getAddress(payer)) continue;
    if (++inspected > MAX_SPONSORED_TXS_RECONCILED) {
      throw new Error(
        `block ${block} has more than ${MAX_SPONSORED_TXS_RECONCILED} sponsored transactions of ${payer}`,
      );
    }
    const receipt = await receiptOf(tx.hash);
    const fee = big(receipt.gasUsed) * big(receipt.effectiveGasPrice);
    const before = await client().getBalance({ address: tx.from, blockNumber: block - 1n });
    const after = await client().getBalance({ address: tx.from, blockNumber: block });
    // A sponsored transaction the payer rejected can still be included and charged to the sender.
    if (before - after === fee + (receipt.status === '0x1' ? big(tx.value) : 0n) && fee > 0n) continue;
    total += fee;
    count++;
  }
  return { total, count, lockWrites };
}

/** Builds the fee-attribution record for one transaction hash. */
export async function attribute(hash: Hex): Promise<Attribution> {
  const found = await rpc<unknown>('eth_getTransactionByHash', [hash]);
  if (!found) throw new Error(`transaction ${hash} is not known to the node`);
  const tx = parseRpc(RawTxSchema, found, 'transaction');
  if (!tx.blockNumber) throw new Error(`transaction ${hash} is not included in a block`);
  const receipt = await receiptOf(hash);
  const block = big(tx.blockNumber);
  const sender = getAddress(tx.from);
  const c = client();
  const [senderBefore, senderAfter] = await Promise.all([
    c.getBalance({ address: sender, blockNumber: block - 1n }),
    c.getBalance({ address: sender, blockNumber: block }),
  ]);
  const fee = big(receipt.gasUsed) * big(receipt.effectiveGasPrice);
  const success = receipt.status === '0x1';
  const value = success ? big(tx.value) : 0n;
  const senderDelta = senderAfter - senderBefore;
  const senderFeeCharged = -senderDelta - value;

  let vault: Attribution['vault'] = null;
  const payer = tx.payer ? getAddress(tx.payer) : null;
  if (tx.type === '0x53' && payer) {
    const [lockedBefore, lockedAfter, inBlock] = await Promise.all([
      c.readContract({
        address: SPONSOR_REGISTRY,
        abi: registryAbi,
        functionName: 'lockedBalanceOf',
        args: [payer],
        blockNumber: block - 1n,
      }),
      c.readContract({
        address: SPONSOR_REGISTRY,
        abi: registryAbi,
        functionName: 'lockedBalanceOf',
        args: [payer],
        blockNumber: block,
      }),
      sponsoredFeesInBlock(block, payer),
    ]);
    const delta = lockedAfter - lockedBefore;
    vault = {
      lockedBefore: lockedBefore.toString(),
      lockedAfter: lockedAfter.toString(),
      deltaWei: delta.toString(),
      sponsoredFeesInBlockWei: inBlock.total.toString(),
      sponsoredTxsInBlock: inBlock.count,
      otherVaultWritesInBlock: inBlock.lockWrites,
      settlementMatches: inBlock.lockWrites === 0 && -delta === inBlock.total,
    };
  }

  let paidBy: Attribution['paidBy'] = 'unclear';
  if (senderFeeCharged === fee && fee > 0n) paidBy = 'sender';
  else if (senderFeeCharged === 0n && vault && BigInt(vault.deltaWei) < 0n) paidBy = 'payer vault';

  const explanation =
    paidBy === 'payer vault'
      ? `Sponsored: the sender's balance moved by ${value === 0n ? 'nothing' : `only the value (${value} wei)`}; the payer's vault dropped by ${-BigInt(vault?.deltaWei ?? 0)} wei in block ${block}, matching the block's sponsored fees (${vault?.sponsoredTxsInBlock} tx) = ${vault?.settlementMatches ? 'yes' : 'no'}.`
      : paidBy === 'sender'
        ? tx.type === '0x53'
          ? `Not sponsored although the receipt names payer ${payer}: the sender paid gasUsed × effectiveGasPrice = ${fee} wei from its own balance. This is what Atlantic does when willPay rejects an included 0x53 transaction.`
          : `Ordinary transaction: the sender paid gasUsed × effectiveGasPrice = ${fee} wei.`
        : 'Balances do not reconcile on their own (other transfers in the same block?); inspect manually.';

  return {
    hash,
    explorer: txUrl(hash),
    type: tx.type,
    block: block.toString(),
    status: success ? 'success' : 'reverted',
    sender,
    designatedPayer: payer,
    gasLimit: big(tx.gas).toString(),
    gasUsed: big(receipt.gasUsed).toString(),
    effectiveGasPrice: big(receipt.effectiveGasPrice).toString(),
    feeWei: fee.toString(),
    valueWei: big(tx.value).toString(),
    senderBalanceBefore: senderBefore.toString(),
    senderBalanceAfter: senderAfter.toString(),
    senderDeltaWei: senderDelta.toString(),
    senderFeeChargedWei: senderFeeCharged.toString(),
    vault,
    paidBy,
    logs: receipt.logs.length,
    explanation,
  };
}
