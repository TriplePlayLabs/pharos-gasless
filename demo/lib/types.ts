// Shared types of the demo server: what the API needs from the chain, its configuration and its envelopes.
import type { Address, Hex } from 'viem';

import type { Attribution } from '../../cli/lib/attribution.ts';
import type { SponsoredTxFields } from '../../cli/lib/tx53.ts';
import type { VoucherV2 } from '../../cli/lib/v2.ts';

export interface VaultReading {
  readonly lockedWei: bigint;
  readonly waterLevelWei: bigint;
  readonly pendingWithdrawalWei: bigint;
}

export interface PoolReading {
  readonly totalAllocatedWei: bigint;
  readonly poolCapWei: bigint;
  /** v2: what the quota manager may still give (sub-cap minus what it gave). v1: undefined. */
  readonly managerLeftWei?: bigint;
}

export interface QuotaState {
  readonly txLimit: number;
  readonly txUsed: number;
  readonly budgetWei: bigint;
  readonly spentWei: bigint;
  readonly lastSponsoredAt: number;
}

export type BroadcastResult =
  | { readonly admitted: true; readonly hash: Hex; readonly status: 'success' | 'reverted'; readonly block: bigint }
  | { readonly admitted: false; readonly error: string };

/** Every chain action the API uses. Writes are called one at a time (the API serializes them). */
export interface ChainDeps {
  readonly vault: () => Promise<VaultReading>;
  readonly pool: () => Promise<PoolReading>;
  readonly quotaOf: (address: Address) => Promise<QuotaState>;
  readonly accountExists: (address: Address) => Promise<boolean>;
  /** The demo funder sends 1 wei so the sender exists in state (otherwise the node answers errcode 80004). */
  readonly activate: (address: Address) => Promise<Hex>;
  /** v2: quotaManager.activate(holder). v1 (local only): owner setAccount(holder, quota). */
  readonly grantQuota: (holder: Address) => Promise<Hex>;
  /** v2: quotaManager.expireAccount(holder), only for an unused quota the manager gave. */
  readonly expireQuota: (holder: Address) => Promise<Hex>;
  readonly nonceOf: (address: Address) => Promise<bigint>;
  /** Signs a voucher; v2 binds the calldata, gas limit and fee, v1 only the selector. */
  readonly issueVoucher: (v: VoucherV2) => Promise<Hex>;
  readonly simulate: (fields: SponsoredTxFields, sender: Address) => Promise<{ accepted: boolean; detail: string }>;
  readonly broadcast: (raw: Hex) => Promise<BroadcastResult>;
  readonly report: (hash: Hex) => Promise<Attribution>;
  readonly now: () => number;
}

/** The call a sender may make, prepared by the server. `extra` is returned to the page as is. */
export interface PreparedCall {
  readonly to: Address;
  readonly data: Hex;
  readonly extra?: Record<string, unknown>;
}

export type Mode = 'plain' | 'session';

export interface DemoConfig {
  readonly chainId: number;
  readonly sponsor: Address;
  /** The plain-mode target: GaslessCounter, whose ping(1) the sponsor allowlists. */
  readonly counter: Address;
  readonly policy: 'v1' | 'v2';
  readonly explorer: string;
  readonly disabled: boolean;
  readonly minHeadroomWei: bigint;
  readonly quota: { readonly txLimit: number; readonly budgetWei: bigint };
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly voucherTtlSeconds: number;
  readonly activationTtlSeconds: number;
  /** Hosts the activation proof may name (the hosts the server answers). */
  readonly proofDomains: ReadonlySet<string>;
  /** Addresses the demo never activates: the deployment's contracts and accounts, and every role key. */
  readonly protectedAddresses: ReadonlySet<string>;
  /** Shown to the page by /api/config: the counters and, in session mode, the forwarder. */
  readonly publicInfo: Record<string, unknown>;
}

export interface ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  /** The client's rate-limit key as far as the trusted proxies vouch for it (see settings.clientAddress). */
  readonly client: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly body: { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string };
}

/** An error whose message is safe to show to the user. */
export class ClientError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
