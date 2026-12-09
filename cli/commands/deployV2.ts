// pnpm gasless deploy-v2: deploys SessionForwarder, SessionCounter and QuotaGuardSponsorV2 next to the
// submitted v1 (which stays as it is), and configures them. The owner pays the gas; the vault is NOT
// funded here, because a v2 vault needs the full 20 PHRS water level: `pnpm gasless v2-vault` does that.
import { encodeDeployData, encodeFunctionData, formatEther, parseEther, toFunctionSelector, type Hex } from 'viem';

import { ensureFunded } from '../lib/accounts.ts';
import { artifact } from '../lib/abi.ts';
import { confirmTransfer } from '../lib/confirm.ts';
import { SPONSOR_REGISTRY, roleAddress, txUrl, type RoleKey } from '../lib/config.ts';
import { client } from '../lib/rpc.ts';
import { deploy, sendNormal } from '../lib/send.ts';
import { DEPLOYMENT_FILE, ownerKeyFor, requireDeployment, writeJson, type Deployment } from '../lib/store.ts';
import { forwarderAbi, quotaGuardV2Abi } from '../lib/v2.ts';
import { POLICY } from './deploy.ts';

/** What the quota manager (the demo server) may give one new wallet, and in all. */
export const ACTIVATION = { txLimit: 1, budgetWei: parseEther('0.00025'), managerSubCapWei: parseEther('0.0025') };
const OWNER_GAS_FLOAT = parseEther('0.02');
const VAULT_MAX_GAS_PRICE = 1_000_000_000n;
const PING = toFunctionSelector('ping(uint256)');
const EXECUTE = toFunctionSelector(
  'execute((address,address,address,bytes4[],uint64,uint32,uint128,uint256),bytes,bytes)',
);

async function ownerCall(owner: RoleKey, to: Hex, data: Hex, label: string, txs: Record<string, Hex>, value = 0n) {
  const { hash, receipt } = await sendNormal(owner, { to, data, value });
  if (receipt.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
  txs[label] = hash;
  console.log(`  ${label.padEnd(26)} ${txUrl(hash)}`);
}

export async function deployV2Command(force: boolean): Promise<void> {
  const d = requireDeployment();
  if (d.v2 && !force) {
    console.log(`Already deployed: v2 sponsor ${d.v2.sponsor} (use --force to deploy again).`);
    return;
  }
  const owner = ownerKeyFor(d);
  const quotaManager = roleAddress('QUOTA_MANAGER');
  await ensureFunded('SPONSOR_OWNER', OWNER_GAS_FLOAT);
  const txs: Record<string, Hex> = {};

  const fwdArt = artifact('SessionForwarder.sol', 'SessionForwarder');
  const forwarder = await deploy(
    owner,
    encodeDeployData({ abi: fwdArt.abi, bytecode: fwdArt.bytecode, args: [owner.address] }),
  );
  txs.deployForwarder = forwarder.hash;
  console.log(`SessionForwarder     ${forwarder.address}  ${txUrl(forwarder.hash)}`);
  const scArt = artifact('SessionCounter.sol', 'SessionCounter');
  const sessionCounter = await deploy(
    owner,
    encodeDeployData({ abi: scArt.abi, bytecode: scArt.bytecode, args: [forwarder.address] }),
  );
  txs.deploySessionCounter = sessionCounter.hash;
  console.log(`SessionCounter       ${sessionCounter.address}  ${txUrl(sessionCounter.hash)}`);
  const v2Art = artifact('QuotaGuardSponsorV2.sol', 'QuotaGuardSponsorV2');
  const sponsor = await deploy(
    owner,
    encodeDeployData({
      abi: v2Art.abi,
      bytecode: v2Art.bytecode,
      args: [owner.address, SPONSOR_REGISTRY, d.issuer, POLICY, forwarder.address],
    }),
  );
  txs.deploySponsorV2 = sponsor.hash;
  console.log(`QuotaGuardSponsorV2  ${sponsor.address}  ${txUrl(sponsor.hash)}`);

  const onSponsor = (fn: Parameters<typeof encodeFunctionData<typeof quotaGuardV2Abi>>[0]) => encodeFunctionData(fn);
  const s = sponsor.address;
  await ownerCall(
    owner,
    s,
    onSponsor({ abi: quotaGuardV2Abi, functionName: 'setVaultMaxGasPrice', args: [VAULT_MAX_GAS_PRICE] }),
    'vaultMaxGasPrice',
    txs,
  );
  await ownerCall(
    owner,
    s,
    onSponsor({ abi: quotaGuardV2Abi, functionName: 'setCallPermission', args: [d.counter, PING, true] }),
    'allowCounterPing',
    txs,
  );
  await ownerCall(
    owner,
    s,
    onSponsor({ abi: quotaGuardV2Abi, functionName: 'setCallPermission', args: [forwarder.address, EXECUTE, true] }),
    'allowForwarderExecute',
    txs,
  );
  await ownerCall(
    owner,
    s,
    onSponsor({ abi: quotaGuardV2Abi, functionName: 'setCallPermission', args: [sessionCounter.address, PING, true] }),
    'allowSessionCounterPing',
    txs,
  );
  await ownerCall(
    owner,
    s,
    onSponsor({
      abi: quotaGuardV2Abi,
      functionName: 'setQuotaManager',
      args: [
        {
          account: quotaManager,
          txLimit: ACTIVATION.txLimit,
          budgetWei: ACTIVATION.budgetWei,
          subCapWei: ACTIVATION.managerSubCapWei,
        },
      ],
    }),
    'setQuotaManager',
    txs,
  );
  await ownerCall(
    owner,
    forwarder.address,
    encodeFunctionData({
      abi: forwarderAbi,
      functionName: 'setCallPermission',
      args: [sessionCounter.address, PING, true],
    }),
    'forwarderAllowPing',
    txs,
  );

  const record: Deployment = {
    ...d,
    v2: {
      sponsor: s,
      forwarder: forwarder.address,
      sessionCounter: sessionCounter.address,
      quotaManager,
      activation: {
        txLimit: ACTIVATION.txLimit,
        budgetWei: ACTIVATION.budgetWei.toString(),
        managerSubCapWei: ACTIVATION.managerSubCapWei.toString(),
      },
      deployedAtBlock: (await client().getBlockNumber()).toString(),
      txs,
    },
  };
  writeJson(DEPLOYMENT_FILE, record);
  console.log(`\nWrote ${DEPLOYMENT_FILE}. The v2 vault is empty: fund it with pnpm gasless v2-vault --fund <PHRS>.`);
}

/** Funds the v2 vault (owner pays) and/or sets its pool cap, which the contract keeps within the headroom. */
export async function v2VaultCommand(opts: { fund?: string; poolCap?: string; yes: boolean }): Promise<void> {
  const d = requireDeployment();
  if (!d.v2) throw new Error('no v2 deployment: run pnpm gasless deploy-v2 first');
  const owner = ownerKeyFor(d);
  const txs: Record<string, Hex> = {};
  const amountOf = (v: string, flag: string) => {
    if (!/^\d+(\.\d{1,18})?$/.test(v)) throw new Error(`${flag} must be a PHRS amount such as 0.05`);
    return parseEther(v);
  };
  if (opts.fund) {
    const wei = amountOf(opts.fund, '--fund');
    await confirmTransfer(
      `fundVault: the owner ${owner.address} locks ${opts.fund} PHRS in the vault of v2 sponsor ${d.v2.sponsor}.`,
      opts.yes,
    );
    await ownerCall(
      owner,
      d.v2.sponsor,
      encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'fundVault' }),
      'fundVault',
      txs,
      wei,
    );
  }
  if (opts.poolCap) {
    const wei = amountOf(opts.poolCap, '--pool-cap');
    await ownerCall(
      owner,
      d.v2.sponsor,
      encodeFunctionData({ abi: quotaGuardV2Abi, functionName: 'setPoolCap', args: [wei] }),
      'setPoolCap',
      txs,
    );
  }
  const c = client();
  const read = <T>(functionName: 'maxPoolCap' | 'poolCapWei' | 'totalAllocatedWei') =>
    c.readContract({ address: d.v2!.sponsor, abi: quotaGuardV2Abi, functionName }) as Promise<T>;
  const [maxCap, cap, allocated] = await Promise.all([
    read<bigint>('maxPoolCap'),
    read<bigint>('poolCapWei'),
    read<bigint>('totalAllocatedWei'),
  ]);
  console.log(
    `v2 sponsor ${d.v2.sponsor}: pool cap ${formatEther(cap)} PHRS (at most ${formatEther(maxCap)}), allocated ${formatEther(allocated)} PHRS`,
  );
  if (Object.keys(txs).length > 0) writeJson(DEPLOYMENT_FILE, { ...d, v2: { ...d.v2, txs: { ...d.v2.txs, ...txs } } });
}
