// Session mode: the server proposes a grant (one target, one function, one transaction, a short expiry and
// a fee cap), the main wallet signs it, and the session key sends forwarder.execute(grant, signature, call).
import { toFunctionSelector, verifyTypedData, type Address, type Hex } from 'viem';

import { executeCall, grantTypedData, type Grant } from '../../cli/lib/v2.ts';
import { pingCall } from './calls.ts';
import { ClientError, type DemoConfig, type PreparedCall } from './types.ts';

export interface SessionSetup {
  readonly forwarder: Address;
  readonly sessionCounter: Address;
}

const PING = toFunctionSelector('ping(uint256)');

/** The grant the server offers: everything is fixed here, nothing comes from the browser. */
export function makeGrant(
  cfg: DemoConfig,
  holder: Address,
  sender: Address,
  setup: SessionSetup,
  nowMs: number,
): Grant {
  return {
    account: holder,
    sessionKey: sender,
    target: setup.sessionCounter,
    selectors: [PING],
    validUntil: BigInt(Math.floor(nowMs / 1000) + cfg.voucherTtlSeconds),
    maxTxs: 1,
    maxFeeWei: cfg.gasLimit * cfg.maxFeePerGas,
    nonce: BigInt(nowMs),
  };
}

/** The typed data for eth_signTypedData_v4, with bigints as decimal strings for JSON. */
export function grantJson(g: Grant, setup: SessionSetup, chainId: number): Record<string, unknown> {
  const td = grantTypedData(g, setup.forwarder, chainId);
  return {
    ...td,
    message: { ...td.message, validUntil: `${g.validUntil}`, maxFeeWei: `${g.maxFeeWei}`, nonce: `${g.nonce}` },
  };
}

/** Checks the main wallet's signature on the grant and builds the call the session key sends. */
export async function sessionCall(
  grant: Grant,
  signature: Hex,
  setup: SessionSetup,
  chainId: number,
): Promise<PreparedCall> {
  const valid = await verifyTypedData({
    address: grant.account,
    ...grantTypedData(grant, setup.forwarder, chainId),
    signature,
  }).catch(() => false);
  if (!valid) throw new ClientError(400, 'The grant signature is not from the main wallet.');
  return { to: setup.forwarder, data: executeCall(grant, signature, pingCall()) };
}
