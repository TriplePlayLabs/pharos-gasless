// Proof that the browser holds the keys it asks to activate, in the style of Sign-In with Ethereum: the
// quota holder (and, in session mode, the session key too) signs a short EIP-191 message naming the site,
// the chain, both addresses and the time. The server checks the site is one it serves. Shared by the
// server and the page.
import { verifyMessage, type Address, type Hex } from 'viem';

export const PROOF_MAX_AGE_SECONDS = 300;

export interface ActivationRequest {
  /** The host the page was served from, e.g. pharos-gasless.tripleplaylabs.com. */
  readonly domain: string;
  readonly holder: Address;
  readonly sender: Address;
  readonly chainId: number;
  /** Unix seconds when the page signed. */
  readonly issuedAt: number;
}

export function activationMessage(r: ActivationRequest): string {
  return [
    `${r.domain} wants you to activate a gasless demo quota on Pharos Atlantic testnet.`,
    '',
    `Quota holder: ${r.holder}`,
    `Sending key: ${r.sender}`,
    `URI: https://${r.domain}`,
    `Chain ID: ${r.chainId}`,
    `Issued At: ${r.issuedAt}`,
  ].join('\n');
}

/** True when `signer` signed the message for this request, the domain is one we serve, and it is fresh. */
export async function verifyActivation(
  r: ActivationRequest,
  signer: Address,
  signature: Hex,
  nowSeconds: number,
  domains: ReadonlySet<string>,
): Promise<boolean> {
  if (!domains.has(r.domain.toLowerCase())) return false;
  if (Math.abs(nowSeconds - r.issuedAt) > PROOF_MAX_AGE_SECONDS) return false;
  try {
    return await verifyMessage({ address: signer, message: activationMessage(r), signature });
  } catch {
    return false;
  }
}
