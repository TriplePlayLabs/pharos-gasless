// QuotaGuardSponsorV2 and the session-key contracts: ABIs, the v2 voucher (bound to the exact calldata,
// gas limit and fee) and the EIP-712 session grant. `v2.test.ts` cross-checks these against the build.
import { encodeFunctionData, hashTypedData, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { signTypedData } from 'viem/accounts';

import { PAYMENT_CONTEXT } from './abi.ts';
import { packVoucher, selectorOf } from './sponsorship.ts';

const ACCOUNT = '(uint32 txLimit, uint32 txUsed, uint40 lastSponsoredAt, uint72 budgetWei, uint72 spentWei)';
const MANAGER = '(address account, uint32 txLimit, uint72 budgetWei, uint256 subCapWei)';
export const GRANT_TUPLE =
  '(address account, address sessionKey, address target, bytes4[] selectors, uint64 validUntil, uint32 maxTxs, uint128 maxFeeWei, uint256 nonce)';

export const quotaGuardV2Abi = parseAbi([
  `function willPay(${PAYMENT_CONTEXT} ctx) returns (bool)`,
  `function preflight(${PAYMENT_CONTEXT} ctx) view returns (uint8 reason, uint256 reservedWei, address quotaHolder)`,
  `function accountOf(address who) view returns (${ACCOUNT})`,
  'function managedAccount(address who) view returns (bool)',
  `function manager() view returns (address account, uint32 txLimit, uint72 budgetWei, uint256 subCapWei)`,
  'function managerAllocatedWei() view returns (uint256)',
  'function poolCapWei() view returns (uint256)',
  'function maxPoolCap() view returns (uint256)',
  'function totalAllocatedWei() view returns (uint256)',
  'function totalReservedWei() view returns (uint256)',
  'function forwarder() view returns (address)',
  'function owner() view returns (address)',
  'function voucherIssuer() view returns (address)',
  'function isAllowedCall(address target, bytes4 selector) view returns (bool)',
  'function activate(address who)',
  'function expireAccount(address who)',
  `function setQuotaManager(${MANAGER} m)`,
  'function setCallPermission(address target, bytes4 selector, bool allowed)',
  'function setAccount(address who, uint32 txLimit, uint72 budgetWei)',
  'function setPoolCap(uint256 poolCap)',
  'function fundVault() payable',
  'function setVaultMaxGasPrice(uint256 maxGasPrice)',
  'event AccountActivated(address indexed account, address indexed by)',
  'event SessionCharged(address indexed account, address indexed sessionKey, uint256 reservedWei)',
  'error Denied(uint8 reason)',
  'error AccountNotNew()',
  'error ManagerSubCapReached(uint256 managerAllocatedWei, uint256 subCapWei)',
  'error AllocationExceedsPoolCap(uint256 totalAllocatedWei, uint256 poolCapWei)',
  'error PoolCapAboveHeadroom(uint256 poolCapWei, uint256 maxPoolCapWei)',
  'error NotQuotaManager()',
  'error NotExpirable()',
]);

export const forwarderAbi = parseAbi([
  `function execute(${GRANT_TUPLE} grant, bytes signature, bytes data) returns (bool success, bytes result)`,
  `function check(${GRANT_TUPLE} grant, bytes signature, address sessionKey, bytes data, uint256 reserveWei) view returns (uint8)`,
  `function grantDigest(${GRANT_TUPLE} g) view returns (bytes32)`,
  'function usageOf(bytes32 digest) view returns (uint32 txs, uint128 feeWei)',
  'function revoke(uint256 nonce)',
  'function revokeBelow(uint256 nonce)',
  'function setCallPermission(address target, bytes4 selector, bool allowed)',
  'function isAllowedCall(address target, bytes4 selector) view returns (bool)',
]);

export const sessionCounterAbi = parseAbi([
  'function ping(uint256 value)',
  'function pings(address caller) view returns (uint256)',
  'function trustedForwarder() view returns (address)',
]);

export const SESSION_CHECKS = [
  'Ok',
  'WrongSessionKey',
  'Expired',
  'Revoked',
  'BadGrant',
  'DataTooShort',
  'TargetNotAllowed',
  'SelectorNotGranted',
  'TxLimitReached',
  'FeeLimitReached',
  'BadSignature',
] as const;

// ------------------------------------------------------------------ voucher v2

export interface VoucherV2 {
  readonly sender: Address;
  readonly target: Address;
  readonly data: Hex;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly nonce: bigint;
  readonly expiry: bigint;
}

export const VOUCHER_V2_TYPES = {
  SponsorVoucher: [
    { name: 'sender', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selector', type: 'bytes4' },
    { name: 'callDataHash', type: 'bytes32' },
    { name: 'gasLimit', type: 'uint64' },
    { name: 'maxFeePerGas', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'expiry', type: 'uint64' },
  ],
} as const;

export const voucherV2Domain = (sponsor: Address, chainId: number) =>
  ({ name: 'QuotaGuardSponsor', version: '2', chainId, verifyingContract: sponsor }) as const;

const voucherV2Message = (v: VoucherV2) => ({
  sender: v.sender,
  target: v.target,
  selector: selectorOf(v.data),
  callDataHash: keccak256(v.data),
  gasLimit: v.gasLimit,
  maxFeePerGas: v.maxFeePerGas,
  nonce: v.nonce,
  expiry: v.expiry,
});

export function voucherV2Digest(v: VoucherV2, sponsor: Address, chainId: number): Hex {
  return hashTypedData({
    domain: voucherV2Domain(sponsor, chainId),
    types: VOUCHER_V2_TYPES,
    primaryType: 'SponsorVoucher',
    message: voucherV2Message(v),
  });
}

/** Signs a v2 voucher with the issuer key and packs it as payerData (105 bytes, same layout as v1). */
export async function issueVoucherV2(v: VoucherV2, sponsor: Address, chainId: number, issuerKey: Hex): Promise<Hex> {
  const signature = await signTypedData({
    privateKey: issuerKey,
    domain: voucherV2Domain(sponsor, chainId),
    types: VOUCHER_V2_TYPES,
    primaryType: 'SponsorVoucher',
    message: voucherV2Message(v),
  });
  return packVoucher(v.nonce, v.expiry, signature);
}

// ------------------------------------------------------------------ session grant

export interface Grant {
  readonly account: Address;
  readonly sessionKey: Address;
  readonly target: Address;
  readonly selectors: readonly Hex[];
  readonly validUntil: bigint;
  readonly maxTxs: number;
  readonly maxFeeWei: bigint;
  readonly nonce: bigint;
}

export const GRANT_TYPES = {
  Grant: [
    { name: 'account', type: 'address' },
    { name: 'sessionKey', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selectors', type: 'bytes4[]' },
    { name: 'validUntil', type: 'uint64' },
    { name: 'maxTxs', type: 'uint32' },
    { name: 'maxFeeWei', type: 'uint128' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export const grantDomain = (forwarder: Address, chainId: number) =>
  ({ name: 'SessionForwarder', version: '1', chainId, verifyingContract: forwarder }) as const;

/** The typed data a main account signs (eth_signTypedData_v4 or a local key). */
export function grantTypedData(g: Grant, forwarder: Address, chainId: number) {
  return {
    domain: grantDomain(forwarder, chainId),
    types: GRANT_TYPES,
    primaryType: 'Grant' as const,
    message: { ...g, selectors: [...g.selectors] },
  };
}

export const grantDigest = (g: Grant, forwarder: Address, chainId: number): Hex =>
  hashTypedData(grantTypedData(g, forwarder, chainId));

const grantArg = (g: Grant) => ({ ...g, selectors: [...g.selectors] });

/** Calldata for forwarder.execute(grant, signature, data): what the session key sends. */
export function executeCall(g: Grant, signature: Hex, data: Hex): Hex {
  return encodeFunctionData({ abi: forwarderAbi, functionName: 'execute', args: [grantArg(g), signature, data] });
}

/** Calldata for forwarder.check(...), for a server-side read before issuing a voucher. */
export function checkCall(g: Grant, signature: Hex, sessionKey: Address, data: Hex, reserveWei: bigint): Hex {
  return encodeFunctionData({
    abi: forwarderAbi,
    functionName: 'check',
    args: [grantArg(g), signature, sessionKey, data, reserveWei],
  });
}
