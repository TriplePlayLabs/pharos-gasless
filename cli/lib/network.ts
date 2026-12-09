// Pharos Atlantic Testnet: chain id, public endpoints and the viem chain. Browser-safe (no Node imports),
// so the demo page can use it too.
import { defineChain } from 'viem';

export const ATLANTIC_CHAIN_ID = 688_689;
export const PUBLIC_RPC_URL = 'https://atlantic.dplabs-internal.com';
export const EXPLORER_URL = 'https://atlantic.pharosscan.xyz';

export const atlantic = defineChain({
  id: ATLANTIC_CHAIN_ID,
  name: 'Pharos Atlantic Testnet',
  nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 },
  rpcUrls: { default: { http: [PUBLIC_RPC_URL] } },
  blockExplorers: { default: { name: 'PharosScan', url: EXPLORER_URL } },
  testnet: true,
});
