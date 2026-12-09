import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, toFunctionSelector, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';

import { artifact } from './abi.ts';
import {
  executeCall,
  forwarderAbi,
  grantDigest,
  grantTypedData,
  issueVoucherV2,
  quotaGuardV2Abi,
  voucherV2Digest,
  voucherV2Domain,
  VOUCHER_V2_TYPES,
} from './v2.ts';
import { keccak256 } from 'viem';
import { selectorOf } from './sponsorship.ts';

const pad = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const PING = toFunctionSelector('ping(uint256)');
const GRANT = {
  account: pad(0xa11ce),
  sessionKey: pad(0x5e55),
  target: pad(0xc0),
  selectors: [PING],
  validUntil: 1_796_000_000n,
  maxTxs: 3,
  maxFeeWei: 10n ** 15n,
  nonce: 7n,
};
const VOUCHER = {
  sender: pad(0xa11ce),
  target: pad(0xc0),
  data: `${PING}0000000000000000000000000000000000000000000000000000000000000001` as const,
  gasLimit: 100_000n,
  maxFeePerGas: 10n ** 9n,
  nonce: 42n,
  expiry: 1_796_003_600n,
};

// The same constants are asserted on chain in test/v2/Digests.t.sol.
test('grant and v2 voucher digests match the Solidity contracts', () => {
  assert.equal(
    grantDigest(GRANT, pad(0xf0f0), 688689),
    '0x1874c45c2ee49dabfe60d73b1910f56074e8751ed42f5b5f1882ff10ce894501',
  );
  assert.equal(
    voucherV2Digest(VOUCHER, pad(0xa0a0), 688689),
    '0xcb1354c0a92bacf66d4b4485800b22978cf0fa58022e8915e1204be8419d39a9',
  );
});

test('a v2 voucher binds the calldata, gas and fee and recovers to the issuer', async () => {
  const key = generatePrivateKey();
  const payerData = await issueVoucherV2(VOUCHER, pad(0xa0a0), 688689, key);
  assert.equal((payerData.length - 2) / 2, 105);
  const signature = `0x${payerData.slice(2 + 80)}` as const;
  const message = {
    sender: VOUCHER.sender,
    target: VOUCHER.target,
    selector: selectorOf(VOUCHER.data),
    callDataHash: keccak256(VOUCHER.data),
    gasLimit: VOUCHER.gasLimit,
    maxFeePerGas: VOUCHER.maxFeePerGas,
    nonce: VOUCHER.nonce,
    expiry: VOUCHER.expiry,
  };
  const domain = voucherV2Domain(pad(0xa0a0), 688689);
  const types = VOUCHER_V2_TYPES;
  assert.equal(
    await recoverTypedDataAddress({ domain, types, primaryType: 'SponsorVoucher', message, signature }),
    privateKeyToAddress(key),
  );
  for (const changed of [
    { gasLimit: 100_001n },
    { maxFeePerGas: 2n * 10n ** 9n },
    { data: `${PING}${'00'.repeat(31)}02` },
  ]) {
    assert.notEqual(
      voucherV2Digest({ ...VOUCHER, ...changed } as typeof VOUCHER, pad(0xa0a0), 688689),
      voucherV2Digest(VOUCHER, pad(0xa0a0), 688689),
    );
  }
});

test('the grant typed data is what eth_signTypedData_v4 needs, and execute round-trips', () => {
  const td = grantTypedData(GRANT, pad(0xf0f0), 688689);
  assert.equal(td.primaryType, 'Grant');
  assert.deepEqual(td.domain, {
    name: 'SessionForwarder',
    version: '1',
    chainId: 688689,
    verifyingContract: pad(0xf0f0),
  });
  const sig = `0x${'11'.repeat(65)}` as const;
  const call = executeCall(GRANT, sig, VOUCHER.data);
  const decoded = decodeFunctionData({ abi: forwarderAbi, data: call });
  assert.equal(decoded.functionName, 'execute');
  assert.equal(decoded.args[1], sig);
  assert.equal(decoded.args[2], VOUCHER.data);
});

test('the v2 and forwarder ABIs match the Foundry build', () => {
  const check = (
    abi: readonly { type: string; name?: string }[],
    built: readonly { type: string; name?: string }[],
  ) => {
    const names = new Set(built.filter((e) => e.type === 'function').map((e) => e.name));
    for (const f of abi.filter((e) => e.type === 'function')) assert.ok(names.has(f.name), f.name);
  };
  check(quotaGuardV2Abi, artifact('QuotaGuardSponsorV2.sol', 'QuotaGuardSponsorV2').abi as never);
  check(forwarderAbi, artifact('SessionForwarder.sol', 'SessionForwarder').abi as never);
});
