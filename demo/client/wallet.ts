/// <reference lib="dom" />
// The keys the page signs with. Burner keys are made here and kept in sessionStorage; they never leave the
// page. In session mode the main wallet is the browser's wallet extension when there is one (it signs the
// activation proof and the grant, never a transaction), otherwise a second burner.
import { createWalletClient, custom, isHex, numberToHex, type Address, type EIP1193Provider, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { atlantic as ATLANTIC } from '../../cli/lib/network.ts';

export interface Signer {
  readonly address: Address;
  readonly kind: 'burner' | 'extension';
  readonly signMessage: (message: string) => Promise<Hex>;
  readonly signTypedData: (typedData: TypedData) => Promise<Hex>;
}

export interface TypedData {
  readonly domain: Record<string, unknown>;
  readonly types: Record<string, readonly { name: string; type: string }[]>;
  readonly primaryType: string;
  readonly message: Record<string, unknown>;
}

export function storedKey(storageKey: string): Hex {
  const stored = sessionStorage.getItem(storageKey);
  if (stored && isHex(stored) && stored.length === 66) return stored;
  const key = generatePrivateKey();
  sessionStorage.setItem(storageKey, key);
  return key;
}

export function burnerSigner(key: Hex): Signer {
  const account = privateKeyToAccount(key);
  return {
    address: account.address,
    kind: 'burner',
    signMessage: (message) => account.signMessage({ message }),
    signTypedData: (td) => account.signTypedData(td as Parameters<typeof account.signTypedData>[0]),
  };
}

function injected(): EIP1193Provider | undefined {
  return (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
}

export const hasExtension = (): boolean => injected() !== undefined;

/** Connects the extension and switches it to Atlantic (adding the network if the wallet lacks it). */
export async function extensionSigner(): Promise<Signer> {
  const provider = injected();
  if (!provider) throw new Error('No wallet extension found.');
  const wallet = createWalletClient({ chain: ATLANTIC, transport: custom(provider) });
  const [address] = await wallet.requestAddresses();
  if (!address) throw new Error('The wallet shared no account.');
  try {
    await wallet.switchChain({ id: ATLANTIC.id });
  } catch {
    await wallet.addChain({ chain: ATLANTIC });
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: numberToHex(ATLANTIC.id) }] });
  }
  return {
    address,
    kind: 'extension',
    signMessage: (message) => wallet.signMessage({ account: address, message }),
    signTypedData: (td) =>
      wallet.signTypedData({
        account: address,
        ...(td as Omit<Parameters<typeof wallet.signTypedData>[0], 'account'>),
      }),
  };
}
