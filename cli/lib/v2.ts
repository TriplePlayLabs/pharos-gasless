// QuotaGuardSponsorV2 and the session-key contracts: ABIs, the v2 voucher (bound to the exact calldata,
// gas limit and fee) and the EIP-712 session grant. `v2.test.ts` cross-checks these against the build.
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeEventLog,
  encodeFunctionData,
  hashTypedData,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { signTypedData } from 'viem/accounts';

import { PAYMENT_CONTEXT, reasonName } from './abi.ts';
import { redact } from './config.ts';
import { explainRevert } from './send.ts';
import { packVoucher, selectorOf } from './sponsorship.ts';

const ACCOUNT = '(uint32 txLimit, uint32 txUsed, uint40 lastSponsoredAt, uint72 budgetWei, uint72 spentWei)';
const MANAGER = '(address account, uint32 txLimit, uint72 budgetWei, uint256 subCapWei)';
export const GRANT_TUPLE =
  '(address account, address sessionKey, address target, bytes4[] selectors, uint64 validUntil, uint32 maxTxs, uint128 maxFeeWei, uint256 nonce)';

export const quotaGuardV2Abi = parseAbi([
  `function willPay(${PAYMENT_CONTEXT} ctx) returns (bool)`,
  `function preflight(${PAYMENT_CONTEXT} ctx) view returns (uint8 reason, uint256 reservedWei, address quotaHolder)`,
  `function accountOf(address who) view returns (${ACCOUNT})`,
  'function policy() view returns (uint64 maxGasPerCall, uint64 cooldownSeconds, uint120 maxFeePerGas, bool allowValue)',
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
  'event Sponsored(address indexed sender, address indexed target, bytes4 indexed selector, uint64 txNonce, uint256 reservedWei, uint32 txUsed, uint72 spentWei)',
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
  'event Executed(bytes32 indexed grantDigest, address indexed account, address indexed sessionKey, address target, bytes4 selector, bool success, uint32 txsUsed, uint128 feeWeiUsed)',
  'event Revoked(address indexed account, uint256 nonce)',
  'error SessionDenied(uint8 reason)',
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

export type SessionCheck = (typeof SESSION_CHECKS)[number];

export function sessionCheckName(code: number): SessionCheck | `Unknown(${number})` {
  return SESSION_CHECKS[code] ?? `Unknown(${code})`;
}

/** Decodes custom errors from QuotaGuardSponsorV2 and SessionForwarder, falling back to explainRevert. */
export function explainV2Revert(err: unknown): string {
  const format = (errorName: string, args: readonly unknown[] | undefined): string => {
    if (errorName === 'Denied') return `Denied(${reasonName(Number(args?.[0]))})`;
    if (errorName === 'SessionDenied') return `SessionDenied(${sessionCheckName(Number(args?.[0]))})`;
    if (args && args.length > 0) return `${errorName}(${args.map((a) => String(a)).join(', ')})`;
    return errorName;
  };
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName) {
      return format(reverted.data.errorName, reverted.data.args);
    }
    const raw = (err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data;
    if (raw) {
      for (const abi of [quotaGuardV2Abi, forwarderAbi] as const) {
        try {
          const decoded = decodeErrorResult({ abi, data: raw });
          return format(decoded.errorName, decoded.args);
        } catch {
          // try next ABI
        }
      }
    }
    if (err.details) return redact(err.details);
  }
  return explainRevert(err);
}

export interface V2ReceiptEvents {
  readonly sponsored?: Record<string, string>;
  readonly sessionCharged?: Record<string, string>;
  readonly executed?: Record<string, string>;
}

export function decodeV2Events(receipt: TransactionReceipt): V2ReceiptEvents {
  let sponsored: Record<string, string> | undefined;
  let sessionCharged: Record<string, string> | undefined;
  let executed: Record<string, string> | undefined;
  for (const log of receipt.logs) {
    for (const abi of [quotaGuardV2Abi, forwarderAbi] as const) {
      try {
        const ev = decodeEventLog({ abi, data: log.data, topics: log.topics });
        const fields = Object.fromEntries(Object.entries(ev.args).map(([k, v]) => [k, String(v)]));
        if (ev.eventName === 'Sponsored') sponsored = fields;
        else if (ev.eventName === 'SessionCharged') sessionCharged = fields;
        else if (ev.eventName === 'Executed') executed = fields;
        break;
      } catch {
        // log belongs to another contract or ABI
      }
    }
  }
  return { sponsored, sessionCharged, executed };
}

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

/** Signs an EIP-712 session grant off chain (no transaction, no gas). */
export async function signGrant(g: Grant, forwarder: Address, chainId: number, signerKey: Hex): Promise<Hex> {
  return signTypedData({ privateKey: signerKey, ...grantTypedData(g, forwarder, chainId) });
}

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
