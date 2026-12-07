// pnpm gasless deploy: deploys GaslessCounter (twice) and QuotaGuardSponsor, then configures the policy:
// ping(uint256) on the first counter is allowlisted, accounts A and B get a reserved quota, C gets none.
import { encodeDeployData, encodeFunctionData, parseEther, toFunctionSelector, type Address, type Hex } from 'viem';

import { ensureFunded } from '../lib/accounts.ts';
import { artifact, quotaGuardAbi } from '../lib/abi.ts';
import { ATLANTIC_CHAIN_ID, SPONSOR_REGISTRY, roleAddress, roleKey, txUrl } from '../lib/config.ts';
import { client } from '../lib/rpc.ts';
import { deploy, sendNormal } from '../lib/send.ts';
import { DEPLOYMENT_FILE, loadDeployment, writeJson, type Deployment } from '../lib/store.ts';

export const POLICY = {
  maxGasPerCall: 250_000n,
  cooldownSeconds: 60n,
  maxFeePerGas: 2_000_000_000n,
  allowValue: false,
} as const;
export const POOL_CAP_WEI = parseEther('0.02');
export const ACCOUNT_QUOTA = { txLimit: 20, budgetWei: parseEther('0.005') } as const;

const OWNER_GAS_FLOAT = parseEther('0.02');

export async function deployCommand(force: boolean): Promise<void> {
  const existing = loadDeployment();
  if (existing && !force) {
    console.log(`Already deployed: sponsor ${existing.sponsor} (use --force to deploy again).`);
    return;
  }
  const owner = roleKey('SPONSOR_OWNER');
  const issuer = roleAddress('ISSUER');
  await ensureFunded('SPONSOR_OWNER', OWNER_GAS_FLOAT);

  const counterArt = artifact('GaslessCounter.sol', 'GaslessCounter');
  const sponsorArt = artifact('QuotaGuardSponsor.sol', 'QuotaGuardSponsor');
  const txs: Record<string, Hex> = {};

  const counter = await deploy(owner, counterArt.bytecode);
  txs.deployCounter = counter.hash;
  console.log(`GaslessCounter (allowlisted)   ${counter.address}  ${txUrl(counter.hash)}`);
  const otherApp = await deploy(owner, counterArt.bytecode);
  txs.deployOtherApp = otherApp.hash;
  console.log(`GaslessCounter (not allowed)   ${otherApp.address}  ${txUrl(otherApp.hash)}`);

  const sponsorCode = encodeDeployData({
    abi: sponsorArt.abi,
    bytecode: sponsorArt.bytecode,
    args: [owner.address, SPONSOR_REGISTRY, issuer, POLICY, POOL_CAP_WEI],
  });
  const sponsor = await deploy(owner, sponsorCode);
  txs.deploySponsor = sponsor.hash;
  console.log(`QuotaGuardSponsor              ${sponsor.address}  ${txUrl(sponsor.hash)}`);

  const call = async (label: string, data: Hex): Promise<void> => {
    const { hash, receipt } = await sendNormal(owner, { to: sponsor.address, data });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    txs[label] = hash;
    console.log(`  ${label.padEnd(26)} ${txUrl(hash)}`);
  };
  const ping = toFunctionSelector('ping(uint256)');
  await call(
    'allowPing',
    encodeFunctionData({ abi: quotaGuardAbi, functionName: 'setCallPermission', args: [counter.address, ping, true] }),
  );
  const accounts: Record<string, { address: Address; txLimit: number; budgetWei: string }> = {};
  for (const role of ['ACCOUNT_A', 'ACCOUNT_B'] as const) {
    const address = roleAddress(role);
    await call(
      `quota${role.slice(-1)}`,
      encodeFunctionData({
        abi: quotaGuardAbi,
        functionName: 'setAccount',
        args: [address, ACCOUNT_QUOTA.txLimit, ACCOUNT_QUOTA.budgetWei],
      }),
    );
    accounts[role] = { address, txLimit: ACCOUNT_QUOTA.txLimit, budgetWei: ACCOUNT_QUOTA.budgetWei.toString() };
  }
  accounts.ACCOUNT_C = { address: roleAddress('ACCOUNT_C'), txLimit: 0, budgetWei: '0' };
  await call(
    'vaultMaxGasPrice',
    encodeFunctionData({ abi: quotaGuardAbi, functionName: 'setVaultMaxGasPrice', args: [1_000_000_000n] }),
  );

  const block = await client().getBlockNumber();
  const record: Deployment = {
    chainId: ATLANTIC_CHAIN_ID,
    sponsor: sponsor.address,
    counter: counter.address,
    otherApp: otherApp.address,
    owner: owner.address,
    issuer,
    txs,
    deployedAtBlock: block.toString(),
    policy: {
      maxGasPerCall: POLICY.maxGasPerCall.toString(),
      cooldownSeconds: POLICY.cooldownSeconds.toString(),
      maxFeePerGas: POLICY.maxFeePerGas.toString(),
      allowValue: POLICY.allowValue,
    },
    poolCapWei: POOL_CAP_WEI.toString(),
    accounts,
  };
  writeJson(DEPLOYMENT_FILE, record);
  console.log(`\nWrote ${DEPLOYMENT_FILE}. Next: pnpm gasless vault --fund <PHRS>`);
}
