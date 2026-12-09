// Every value `watch` needs, read in one eth_call through Multicall3, so all of it comes from one block
// and one round costs one RPC request (the public RPC allows 500 per 5 minutes).
import type { Address, ContractFunctionParameters } from 'viem';

import { multicall3ViewsAbi, quotaGuardAbi, registryAbi } from './abi.ts';
import { MULTICALL3, SPONSOR_REGISTRY } from './config.ts';
import { client } from './rpc.ts';
import type { QuotaReading, VaultReading } from './watch.ts';

export interface WatchedAccount {
  readonly label: string;
  readonly address: Address;
}

interface AccountStruct {
  readonly txLimit: number;
  readonly txUsed: number;
  readonly budgetWei: bigint;
  readonly spentWei: bigint;
}

function asBigint(value: unknown, what: string): bigint {
  if (typeof value !== 'bigint') throw new Error(`Multicall3 returned no number for ${what}`);
  return value;
}

function asAccount(value: unknown, what: string): AccountStruct {
  const a = value as Partial<AccountStruct> | null;
  if (
    !a ||
    typeof a.txLimit !== 'number' ||
    typeof a.txUsed !== 'number' ||
    typeof a.budgetWei !== 'bigint' ||
    typeof a.spentWei !== 'bigint'
  ) {
    throw new Error(`Multicall3 returned no account for ${what}`);
  }
  return a as AccountStruct;
}

export async function readVault(
  sponsor: Address,
  owner: Address,
  accounts: readonly WatchedAccount[],
): Promise<VaultReading> {
  const registry = { address: SPONSOR_REGISTRY, abi: registryAbi } as const;
  const guard = { address: sponsor, abi: quotaGuardAbi } as const;
  const multicall = { address: MULTICALL3, abi: multicall3ViewsAbi } as const;
  const contracts: ContractFunctionParameters[] = [
    { ...multicall, functionName: 'getBlockNumber' },
    { ...registry, functionName: 'lockedBalanceOf', args: [sponsor] },
    { ...registry, functionName: 'maxGasPriceOf', args: [sponsor] },
    { ...registry, functionName: 'withdrawalOf', args: [sponsor] },
    { ...multicall, functionName: 'getEthBalance', args: [owner] },
    { ...guard, functionName: 'totalAllocatedWei' },
    { ...guard, functionName: 'poolCapWei' },
    ...accounts.map((a) => ({ ...guard, functionName: 'accountOf', args: [a.address] })),
  ];
  const results: readonly unknown[] = await client().multicall({
    multicallAddress: MULTICALL3,
    allowFailure: false,
    contracts,
  });

  const withdrawal = results[3];
  if (!Array.isArray(withdrawal)) throw new Error('Multicall3 returned no withdrawal');
  const quotas: QuotaReading[] = accounts.map((acc, i) => {
    const a = asAccount(results[7 + i], acc.label);
    return { ...acc, txLimit: a.txLimit, txUsed: a.txUsed, budgetWei: a.budgetWei, spentWei: a.spentWei };
  });
  return {
    block: asBigint(results[0], 'the block number'),
    lockedWei: asBigint(results[1], 'the locked balance'),
    maxGasPriceWei: asBigint(results[2], 'the max gas price'),
    pendingWithdrawalWei: asBigint(withdrawal[0], 'the pending withdrawal'),
    ownerBalanceWei: asBigint(results[4], "the owner's balance"),
    totalAllocatedWei: asBigint(results[5], 'the allocated quota'),
    poolCapWei: asBigint(results[6], 'the pool cap'),
    quotas,
  };
}
