// zod schemas for the raw JSON-RPC answers the CLI reads without viem's own parsing, including the
// Pharos-specific fields (`isExist` in eth_getProof, `payer` and `payerData` on 0x53 transactions).
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { z } from 'zod';

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/, 'not hex') as unknown as z.ZodType<Hex>;
const quantity = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/, 'not a quantity') as unknown as z.ZodType<Hex>;
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'not a 32-byte hash') as unknown as z.ZodType<Hex>;
const address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), 'not an address')
  .transform((v) => getAddress(v)) as unknown as z.ZodType<Address>;

export const ProofSchema = z.object({
  isExist: z.boolean().optional(),
  nonce: quantity,
  balance: quantity,
});

export const RawTxSchema = z.object({
  hash,
  type: quantity,
  from: address,
  to: address.nullable(),
  value: quantity,
  nonce: quantity,
  gas: quantity,
  maxFeePerGas: quantity.optional(),
  payer: address.optional(),
  payerData: hex.optional(),
  blockNumber: quantity.nullable(),
});

export const RawReceiptSchema = z.object({
  status: quantity,
  gasUsed: quantity,
  effectiveGasPrice: quantity,
  logs: z.array(z.object({ address, topics: z.array(hash), data: hex })),
});

/** At most this many transactions per block are inspected when reconciling a vault's settlement. */
export const MAX_BLOCK_TXS_INSPECTED = 2_000;

export const RawBlockSchema = z.object({
  transactions: z.array(RawTxSchema).max(MAX_BLOCK_TXS_INSPECTED, 'block has too many transactions to inspect'),
});

export function parseRpc<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`unexpected ${what} from the RPC: ${issue?.path.join('.') || '(root)'} ${issue?.message ?? ''}`);
  }
  return parsed.data;
}
