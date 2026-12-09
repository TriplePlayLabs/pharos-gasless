// The demo server's real chain actions, built from the CLI's libraries. Keys come only from the
// environment through roleKey(); they sign here and are never logged or sent to the browser.
//   v2 (public): DEMO_FUNDER sends 1 wei, QUOTA_MANAGER calls activate()/expireAccount(), ISSUER signs
//                vouchers bound to the exact call. A leaked server key can at most fill the manager's sub-cap.
//   v1 (localhost only): the owner key calls setAccount, after the API's checks.
import { BaseError, encodeFunctionData, parseAbiItem, type Address, type Hex } from 'viem';

import { accountState } from '../../cli/lib/accounts.ts';
import { quotaGuardAbi } from '../../cli/lib/abi.ts';
import { attribute } from '../../cli/lib/attribution.ts';
import { ATLANTIC_CHAIN_ID, redact, roleKey, type RoleKey } from '../../cli/lib/config.ts';
import { client, rpc } from '../../cli/lib/rpc.ts';
import { sendNormal, simulateWillPay, vaultState, waitForReceipt } from '../../cli/lib/send.ts';
import { issueVoucher } from '../../cli/lib/sponsorship.ts';
import { selectorOf } from '../../cli/lib/sponsorship.ts';
import { issueVoucherV2, quotaGuardV2Abi } from '../../cli/lib/v2.ts';
import type { BroadcastResult, ChainDeps, PoolReading, QuotaState } from './types.ts';

const ACTIVATION_WEI = 1n;
const TRANSFER_GAS = 21_000n;
const RECOVERY_BLOCKS = 10_000n;

export interface ChainSetup {
  readonly policy: 'v1' | 'v2';
  readonly sponsor: Address;
  readonly quota: { readonly txLimit: number; readonly budgetWei: bigint };
  /** v2: the block the sponsor was deployed in, the lower bound for recovering activations. */
  readonly deployedAtBlock?: bigint;
}

async function mustSucceed(label: string, run: Promise<{ hash: Hex; receipt: { status: string } }>): Promise<Hex> {
  const { hash, receipt } = await run;
  if (receipt.status !== 'success') throw new Error(`${label} reverted in ${hash}`);
  return hash;
}

async function broadcast(raw: Hex): Promise<BroadcastResult> {
  let hash: Hex;
  try {
    hash = await rpc<Hex>('eth_sendRawTransaction', [raw]);
  } catch (err) {
    return {
      admitted: false,
      error: redact(err instanceof BaseError ? (err.details ?? err.shortMessage) : 'RPC error'),
    };
  }
  const receipt = await waitForReceipt(hash);
  if (!receipt) throw new Error(`no receipt for ${hash}`);
  return { admitted: true, hash, status: receipt.status, block: receipt.blockNumber };
}

async function quotaOf(sponsor: Address, who: Address): Promise<QuotaState> {
  const a = await client().readContract({
    address: sponsor,
    abi: quotaGuardAbi,
    functionName: 'accountOf',
    args: [who],
  });
  return {
    txLimit: a.txLimit,
    txUsed: a.txUsed,
    budgetWei: a.budgetWei,
    spentWei: a.spentWei,
    lastSponsoredAt: Number(a.lastSponsoredAt),
  };
}

async function pool(policy: 'v1' | 'v2', sponsor: Address): Promise<PoolReading> {
  const c = client();
  const read = (functionName: 'totalAllocatedWei' | 'poolCapWei') =>
    c.readContract({ address: sponsor, abi: quotaGuardAbi, functionName });
  const [totalAllocatedWei, poolCapWei] = await Promise.all([read('totalAllocatedWei'), read('poolCapWei')]);
  if (policy === 'v1') return { totalAllocatedWei, poolCapWei };
  const [manager, given] = await Promise.all([
    c.readContract({ address: sponsor, abi: quotaGuardV2Abi, functionName: 'manager' }),
    c.readContract({ address: sponsor, abi: quotaGuardV2Abi, functionName: 'managerAllocatedWei' }),
  ]);
  const subCap = manager[3];
  return { totalAllocatedWei, poolCapWei, managerLeftWei: subCap > given ? subCap - given : 0n };
}

function quotaWrites(setup: ChainSetup, writer: RoleKey) {
  const call = (label: string, data: Hex) => mustSucceed(label, sendNormal(writer, { to: setup.sponsor, data }));
  if (setup.policy === 'v2') {
    return {
      grantQuota: (holder: Address) =>
        call('activate', encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'activate', args: [holder] })),
      expireQuota: (holder: Address) =>
        call(
          'expireAccount',
          encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'expireAccount', args: [holder] }),
        ),
    };
  }
  const setAccount = (holder: Address, txLimit: number, budgetWei: bigint) =>
    call(
      'setAccount',
      encodeFunctionData({ abi: quotaGuardAbi, functionName: 'setAccount', args: [holder, txLimit, budgetWei] }),
    );
  return {
    grantQuota: (holder: Address) => setAccount(holder, setup.quota.txLimit, setup.quota.budgetWei),
    expireQuota: async (holder: Address) => {
      const q = await quotaOf(setup.sponsor, holder);
      if (q.txUsed !== 0 || q.spentWei !== 0n) throw new Error('quota already used');
      return setAccount(holder, 0, 0n);
    },
  };
}

export function realChain(setup: ChainSetup): ChainDeps {
  const funder = roleKey('DEMO_FUNDER');
  const issuer = roleKey('ISSUER');
  const writer = roleKey(setup.policy === 'v2' ? 'QUOTA_MANAGER' : 'SPONSOR_OWNER');
  const { sponsor } = setup;
  return {
    vault: () => vaultState(sponsor),
    pool: () => pool(setup.policy, sponsor),
    quotaOf: (who) => quotaOf(sponsor, who),
    accountExists: async (address) => (await accountState(address)).exists,
    activate: (address) =>
      mustSucceed('activation', sendNormal(funder, { to: address, value: ACTIVATION_WEI, gas: TRANSFER_GAS })),
    ...quotaWrites(setup, writer),
    nonceOf: async (address) => BigInt(await client().getTransactionCount({ address, blockTag: 'pending' })),
    issueVoucher: (v) =>
      setup.policy === 'v2'
        ? issueVoucherV2(v, sponsor, ATLANTIC_CHAIN_ID, issuer.privateKey)
        : issueVoucher(
            { sender: v.sender, target: v.target, selector: selectorOf(v.data), nonce: v.nonce, expiry: v.expiry },
            sponsor,
            ATLANTIC_CHAIN_ID,
            issuer.privateKey,
          ),
    simulate: (fields, sender) => simulateWillPay(sponsor, fields, sender),
    broadcast,
    report: (hash) => attribute(hash),
    now: () => Date.now(),
  };
}

/** v2: wallets the quota manager activated in recent blocks (lost from memory by a restart). */
export async function recentActivations(setup: ChainSetup): Promise<Address[]> {
  if (setup.policy !== 'v2') return [];
  const c = client();
  const latest = await c.getBlockNumber();
  const floor = latest > RECOVERY_BLOCKS ? latest - RECOVERY_BLOCKS : 0n;
  const fromBlock = setup.deployedAtBlock && setup.deployedAtBlock > floor ? setup.deployedAtBlock : floor;
  const logs = await c.getLogs({
    address: setup.sponsor,
    event: parseAbiItem('event AccountActivated(address indexed account, address indexed by)'),
    args: { by: roleKey('QUOTA_MANAGER').address },
    fromBlock,
    toBlock: latest,
  });
  return [...new Set(logs.flatMap((l) => (l.args.account ? [l.args.account] : [])))];
}
