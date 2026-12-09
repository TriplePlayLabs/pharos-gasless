// The demo server's real chain actions, built from the CLI's libraries. Keys come only from .env through
// roleKey(); they are used to sign here and never logged or sent to the browser.
import { BaseError, encodeFunctionData, type Address, type Hex } from 'viem';

import { accountState } from '../../cli/lib/accounts.ts';
import { quotaGuardAbi } from '../../cli/lib/abi.ts';
import { attribute } from '../../cli/lib/attribution.ts';
import { ATLANTIC_CHAIN_ID, roleKey } from '../../cli/lib/config.ts';
import { client, rpc } from '../../cli/lib/rpc.ts';
import { sendNormal, simulateWillPay, vaultState, waitForReceipt } from '../../cli/lib/send.ts';
import { issueVoucher } from '../../cli/lib/sponsorship.ts';
import type { ChainDeps } from './api.ts';
import { createSerialLock } from './limits.ts';

const ACTIVATION_WEI = 1n;
const TRANSFER_GAS = 21_000n;

export function realChain(sponsor: Address): ChainDeps {
  const funder = roleKey('DEMO_FUNDER');
  const owner = roleKey('SPONSOR_OWNER');
  const issuer = roleKey('ISSUER');
  const serial = createSerialLock();

  const mustSucceed = async (label: string, run: Promise<{ hash: Hex; receipt: { status: string } }>) => {
    const { hash, receipt } = await run;
    if (receipt.status !== 'success') throw new Error(`${label} reverted in ${hash}`);
    return hash;
  };

  return {
    vault: () => vaultState(sponsor),
    pool: async () => {
      const [totalAllocatedWei, poolCapWei] = await Promise.all([
        client().readContract({ address: sponsor, abi: quotaGuardAbi, functionName: 'totalAllocatedWei' }),
        client().readContract({ address: sponsor, abi: quotaGuardAbi, functionName: 'poolCapWei' }),
      ]);
      return { totalAllocatedWei, poolCapWei };
    },
    accountExists: async (address) => (await accountState(address)).exists,
    activate: (address) =>
      serial(() =>
        mustSucceed('activation', sendNormal(funder, { to: address, value: ACTIVATION_WEI, gas: TRANSFER_GAS })),
      ),
    setQuota: (address, txLimit, budgetWei) =>
      serial(() =>
        mustSucceed(
          'setAccount',
          sendNormal(owner, {
            to: sponsor,
            data: encodeFunctionData({
              abi: quotaGuardAbi,
              functionName: 'setAccount',
              args: [address, txLimit, budgetWei],
            }),
          }),
        ),
      ),
    nonceOf: async (address) => BigInt(await client().getTransactionCount({ address, blockTag: 'pending' })),
    issueVoucher: (sender, target, selector, nonce, expiry) =>
      issueVoucher({ sender, target, selector, nonce, expiry }, sponsor, ATLANTIC_CHAIN_ID, issuer.privateKey),
    simulate: (fields, sender) => simulateWillPay(sponsor, fields, sender),
    broadcast: (raw) =>
      serial(async () => {
        let hash: Hex;
        try {
          hash = await rpc<Hex>('eth_sendRawTransaction', [raw]);
        } catch (err) {
          return {
            admitted: false as const,
            error: err instanceof BaseError ? (err.details ?? err.shortMessage) : 'RPC error',
          };
        }
        const receipt = await waitForReceipt(hash);
        if (!receipt) throw new Error(`no receipt for ${hash}`);
        return { admitted: true as const, hash, status: receipt.status, block: receipt.blockNumber };
      }),
    report: (hash) => attribute(hash),
    now: () => Date.now(),
  };
}
