// pnpm gasless vault [--fund PHRS] [--max-gas-price-gwei N] [--withdraw] [--claim]
import { encodeFunctionData, parseEther, parseGwei } from 'viem';

import { quotaGuardAbi, registryAbi } from '../lib/abi.ts';
import { BASE_FEE_WEI, MAX_GAS_PER_TX, MAX_TXS_PER_BLOCK, SPONSOR_REGISTRY, roleKey, txUrl } from '../lib/config.ts';
import { client } from '../lib/rpc.ts';
import { gwei, phrs, sendNormal, vaultState } from '../lib/send.ts';
import { requireDeployment } from '../lib/store.ts';

export interface VaultOptions {
  readonly fund?: string;
  readonly maxGasPriceGwei?: string;
  readonly withdraw?: boolean;
  readonly claim?: boolean;
}

export async function vaultCommand(opts: VaultOptions): Promise<void> {
  const d = requireDeployment();
  const owner = roleKey('SPONSOR_OWNER');
  const send = async (label: string, data: `0x${string}`, value?: bigint): Promise<void> => {
    const { hash, receipt } = await sendNormal(owner, { to: d.sponsor, data, value });
    console.log(`${label}: ${receipt.status}  ${txUrl(hash)}`);
    if (receipt.status !== 'success') throw new Error(`${label} reverted`);
  };

  if (opts.maxGasPriceGwei) {
    const p = parseGwei(opts.maxGasPriceGwei);
    if (p < BASE_FEE_WEI) {
      console.log(`Note: ${gwei(p)} is below the ${gwei(BASE_FEE_WEI)} base fee, so no transaction can use the vault.`);
    }
    await send(
      'setVaultMaxGasPrice',
      encodeFunctionData({ abi: quotaGuardAbi, functionName: 'setVaultMaxGasPrice', args: [p] }),
    );
  }
  if (opts.fund) {
    await send(
      'fundVault',
      encodeFunctionData({ abi: quotaGuardAbi, functionName: 'fundVault' }),
      parseEther(opts.fund),
    );
  }
  if (opts.withdraw) {
    await send(
      'requestVaultWithdrawal',
      encodeFunctionData({ abi: quotaGuardAbi, functionName: 'requestVaultWithdrawal' }),
    );
  }
  if (opts.claim) {
    await send(
      'claimVaultWithdrawal',
      encodeFunctionData({ abi: quotaGuardAbi, functionName: 'claimVaultWithdrawal', args: [owner.address] }),
    );
  }

  const v = await vaultState(d.sponsor);
  const withdrawal = await client().readContract({
    address: SPONSOR_REGISTRY,
    abi: registryAbi,
    functionName: 'withdrawalOf',
    args: [d.sponsor],
  });
  console.log(`\nVault of ${d.sponsor} in SponsorRegistry ${SPONSOR_REGISTRY}`);
  console.log(`  locked balance     ${phrs(v.lockedWei)}`);
  console.log(`  max gas price P    ${gwei(v.maxGasPriceWei)}`);
  console.log(`  water level W      ${MAX_TXS_PER_BLOCK} × ${MAX_GAS_PER_TX} × P = ${phrs(v.waterLevelWei)}`);
  console.log(
    `  pending withdrawal ${phrs(withdrawal[0])}${withdrawal[0] > 0n ? ` (claimable from block ${withdrawal[1]})` : ''}`,
  );
  console.log(
    v.shortfallWei === 0n && v.pendingWithdrawalWei === 0n
      ? '  status             ELIGIBLE: sponsored transactions can use this vault'
      : `  status             NOT ELIGIBLE: lock ${phrs(v.shortfallWei)} more (node error: TX_SPONSOR_BELOW_WATER_LEVEL)`,
  );
}
