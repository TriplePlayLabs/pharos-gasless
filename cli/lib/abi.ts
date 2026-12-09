// ABIs used by the CLI. `abi.test.ts` checks the QuotaGuardSponsor entries against the Foundry build.
import { readFileSync } from 'node:fs';
import { parseAbi, type Abi, type Hex } from 'viem';

export const PAYMENT_CONTEXT =
  '(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData)';

export const sponsorAbi = parseAbi([
  `function willPay(${PAYMENT_CONTEXT} ctx) returns (bool)`,
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
]);

export const quotaGuardAbi = parseAbi([
  `function willPay(${PAYMENT_CONTEXT} ctx) returns (bool)`,
  `function preflight(${PAYMENT_CONTEXT} ctx) view returns (uint8 reason, uint256 reservedWei)`,
  `function reservationOf(${PAYMENT_CONTEXT} ctx) view returns (uint256)`,
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'function accountOf(address who) view returns ((uint32 txLimit, uint32 txUsed, uint40 lastSponsoredAt, uint72 budgetWei, uint72 spentWei))',
  'function remainingOf(address who) view returns (uint32 txLeft, uint72 weiLeft)',
  'function voucherUsed(address sender, uint256 nonce) view returns (bool)',
  'function voucherDigest(address sender, address target, bytes4 selector, uint256 nonce, uint64 expiry) view returns (bytes32)',
  'function voucherIssuer() view returns (address)',
  'function policy() view returns (uint64 maxGasPerCall, uint64 cooldownSeconds, uint120 maxFeePerGas, bool allowValue)',
  'function poolCapWei() view returns (uint256)',
  'function totalAllocatedWei() view returns (uint256)',
  'function isAllowedCall(address target, bytes4 selector) view returns (bool)',
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
  'function registry() view returns (address)',
  'function setCallPermission(address target, bytes4 selector, bool allowed)',
  'function setAccount(address who, uint32 txLimit, uint72 budgetWei)',
  'function setPolicy((uint64 maxGasPerCall, uint64 cooldownSeconds, uint120 maxFeePerGas, bool allowValue) policy_)',
  'function fundVault() payable',
  'function setVaultMaxGasPrice(uint256 maxGasPrice)',
  'function requestVaultWithdrawal()',
  'function claimVaultWithdrawal(address to)',
  'event Sponsored(address indexed sender, address indexed target, bytes4 indexed selector, uint64 txNonce, uint256 reservedWei, uint32 txUsed, uint72 spentWei)',
  'error Denied(uint8 reason)',
]);

export const counterAbi = parseAbi([
  'function ping(uint256 value)',
  'function pong(uint256 value)',
  'function pings(address caller) view returns (uint256)',
  'function total() view returns (uint256)',
  'event Pinged(address indexed caller, uint256 value, uint256 count)',
  'error ZeroValue()',
]);

export const registryAbi = parseAbi([
  'function lock() payable',
  'function lockFor(address payer) payable',
  'function setMaxGasPrice(uint256 maxGasPrice)',
  'function withdraw(uint256 amount)',
  'function claim()',
  'function lockedBalanceOf(address payer) view returns (uint256)',
  'function maxGasPriceOf(address payer) view returns (uint256)',
  'function withdrawalOf(address payer) view returns (uint256 amount, uint256 readyBlock)',
  'event Locked(address indexed payer, uint256 amount, uint256 newBalance)',
]);

/** Multicall3's own views, read inside the same aggregate call (viem's multicall3Abi lists only aggregate3). */
export const multicall3ViewsAbi = parseAbi([
  'function getBlockNumber() view returns (uint256 blockNumber)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
]);

/** The FaucetSponsor's per-sender allowance view (selector 0xbfd2385e, name resolved via 4byte). */
export const faucetSponsorAbi = parseAbi([
  'function allowanceOf(address sender) view returns (uint256)',
  'function currentPeriod() view returns (uint256)',
  'function periodSeconds() view returns (uint32)',
]);

/** Reason codes of QuotaGuardSponsor.Reason, in enum order. */
export const REASONS = [
  'None',
  'Paused',
  'SenderMismatch',
  'WrongChain',
  'NotSingleCall',
  'ValueNotAllowed',
  'TargetNotAllowed',
  'SelectorNotAllowed',
  'GasLimitTooHigh',
  'FeeTooHigh',
  'VoucherMissing',
  'VoucherInvalid',
  'VoucherExpired',
  'VoucherUsed',
  'NoQuota',
  'CooldownActive',
  'TxLimitReached',
  'BudgetExceeded',
  // QuotaGuardSponsorV2 only:
  'SessionInvalid',
] as const;
export type Reason = (typeof REASONS)[number];

export function reasonName(code: number): Reason | `Unknown(${number})` {
  return REASONS[code] ?? `Unknown(${code})`;
}

export interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
}

/** Reads a contract's ABI and creation bytecode from the Foundry build (`forge build`). */
export function artifact(file: string, name: string): Artifact {
  const path = `out/${file}/${name}.json`;
  let json: { abi?: Abi; bytecode?: { object?: string } };
  try {
    json = JSON.parse(readFileSync(path, 'utf8')) as typeof json;
  } catch {
    throw new Error(`missing ${path}: run forge build first`);
  }
  const bytecode = json.bytecode?.object;
  if (!json.abi || !bytecode || !bytecode.startsWith('0x')) throw new Error(`${path} has no ABI or bytecode`);
  return { abi: json.abi, bytecode: bytecode as Hex };
}
