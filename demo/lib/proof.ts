// Proof that the browser holds the wallet it asks to activate: the quota holder signs a short message
// (EIP-191) naming itself, the sending key, the chain and the time. Shared by the server and the page.
import { verifyMessage, type Address, type Hex } from 'viem';

export const PROOF_MAX_AGE_SECONDS = 300;

export interface ActivationRequest {
  readonly holder: Address;
  readonly sender: Address;
  readonly chainId: number;
  /** Unix seconds when the page signed. */
  readonly issuedAt: number;
}

export function activationMessage(r: ActivationRequest): string {
  return [
    'Gasless demo on Pharos Atlantic testnet',
    `Activate quota holder: ${r.holder}`,
    `Sending key: ${r.sender}`,
    `Chain: ${r.chainId}`,
    `Issued at: ${r.issuedAt}`,
  ].join('\n');
}

/** True when `signature` is the holder's signature over the message and the message is fresh. */
export async function verifyActivation(r: ActivationRequest, signature: Hex, nowSeconds: number): Promise<boolean> {
  if (Math.abs(nowSeconds - r.issuedAt) > PROOF_MAX_AGE_SECONDS) return false;
  try {
    return await verifyMessage({ address: r.holder, message: activationMessage(r), signature });
  } catch {
    return false;
  }
}
