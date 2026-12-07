// Building PaymentContext and vouchers exactly as the node and QuotaGuardSponsor see them.
import { concatHex, encodeFunctionData, numberToHex, size, slice, type Address, type Hex } from 'viem';
import { signTypedData } from 'viem/accounts';

import { sponsorAbi } from './abi.ts';
import type { SponsoredTxFields } from './tx53.ts';

export interface PaymentContext {
  readonly chainId: bigint;
  readonly sender: Address;
  readonly nonce: bigint;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly calls: readonly { readonly to: Address; readonly value: bigint; readonly data: Hex }[];
  readonly payerData: Hex;
}

const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/** The context the node derives from a 0x53 transaction: one call, payer_data unchanged. */
export function paymentContextOf(tx: SponsoredTxFields, sender: Address): PaymentContext {
  return {
    chainId: tx.chainId,
    sender,
    nonce: tx.nonce,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    calls: [{ to: tx.to ?? ZERO_ADDRESS, value: tx.value, data: tx.data }],
    payerData: tx.payerData,
  };
}

export function willPayCalldata(ctx: PaymentContext): Hex {
  return encodeFunctionData({ abi: sponsorAbi, functionName: 'willPay', args: [ctx] });
}

export function selectorOf(data: Hex): Hex {
  return size(data) >= 4 ? slice(data, 0, 4) : '0x00000000';
}

export interface Voucher {
  readonly sender: Address;
  readonly target: Address;
  readonly selector: Hex;
  readonly nonce: bigint;
  readonly expiry: bigint;
}

export const VOUCHER_TYPES = {
  SponsorVoucher: [
    { name: 'sender', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selector', type: 'bytes4' },
    { name: 'nonce', type: 'uint256' },
    { name: 'expiry', type: 'uint64' },
  ],
} as const;

export function voucherDomain(sponsor: Address, chainId: number) {
  return { name: 'QuotaGuardSponsor', version: '1', chainId, verifyingContract: sponsor } as const;
}

/** Signs a voucher with the issuer key and packs it as payerData: nonce ‖ expiry ‖ r ‖ s ‖ v (105 bytes). */
export async function issueVoucher(
  voucher: Voucher,
  sponsor: Address,
  chainId: number,
  issuerPrivateKey: Hex,
): Promise<Hex> {
  const signature = await signTypedData({
    privateKey: issuerPrivateKey,
    domain: voucherDomain(sponsor, chainId),
    types: VOUCHER_TYPES,
    primaryType: 'SponsorVoucher',
    message: voucher,
  });
  return packVoucher(voucher.nonce, voucher.expiry, signature);
}

export function packVoucher(nonce: bigint, expiry: bigint, signature: Hex): Hex {
  if (size(signature) !== 65) throw new Error('voucher signature must be 65 bytes');
  return concatHex([numberToHex(nonce, { size: 32 }), numberToHex(expiry, { size: 8 }), signature]);
}

/** Intrinsic calldata gas (EIP-2028): 16 per non-zero byte, 4 per zero byte. */
export function calldataGas(data: Hex): bigint {
  let gas = 0n;
  for (let i = 2; i < data.length; i += 2) gas += data.slice(i, i + 2) === '00' ? 4n : 16n;
  return gas;
}
