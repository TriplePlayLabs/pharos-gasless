import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashTypedData, hexToBigInt, keccak256, recoverTypedDataAddress, size, slice, toHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { calldataGas, issueVoucher, selectorOf, VOUCHER_TYPES, voucherDomain, type Voucher } from './sponsorship.ts';

// The same inputs as test/VoucherDigest.t.sol, which asserts the Solidity side of this digest.
const FIXED_SPONSOR = '0x00000000000000000000000000000000c0ffee00';
const FIXED_VOUCHER: Voucher = {
  sender: '0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01',
  target: '0x409cc749cD3797DCb7398D675F9DcD49a4422170',
  selector: '0x773acdef',
  nonce: 42n,
  expiry: 1_800_000_000n,
};
const SOLIDITY_DIGEST = '0x810f5d3e874967fa5389ed446633e9ab28e2ddb1126a0705b409f6481e866780';
// Derived at run time so the repository holds no key literal; it is only ever used in this test.
const TEST_KEY = keccak256(toHex('quota-guard-sponsor unit test signer'));

test('voucher digest matches QuotaGuardSponsor.voucherDigest', () => {
  const digest = hashTypedData({
    domain: voucherDomain(FIXED_SPONSOR, 688_689),
    types: VOUCHER_TYPES,
    primaryType: 'SponsorVoucher',
    message: FIXED_VOUCHER,
  });
  assert.equal(digest, SOLIDITY_DIGEST);
});

test('issueVoucher packs nonce, expiry and a signature the issuer recovers from', async () => {
  const packed = await issueVoucher(FIXED_VOUCHER, FIXED_SPONSOR, 688_689, TEST_KEY);
  assert.equal(size(packed), 105);
  assert.equal(hexToBigInt(slice(packed, 0, 32)), 42n);
  assert.equal(hexToBigInt(slice(packed, 32, 40)), 1_800_000_000n);
  const signer = await recoverTypedDataAddress({
    domain: voucherDomain(FIXED_SPONSOR, 688_689),
    types: VOUCHER_TYPES,
    primaryType: 'SponsorVoucher',
    message: FIXED_VOUCHER,
    signature: slice(packed, 40),
  });
  assert.equal(signer, privateKeyToAddress(TEST_KEY));
});

test('selectorOf returns the first four bytes, or zero for short calldata', () => {
  assert.equal(selectorOf('0x773acdef0000'), '0x773acdef');
  assert.equal(selectorOf('0x12'), '0x00000000');
});

test('calldataGas charges 16 per non-zero byte and 4 per zero byte', () => {
  assert.equal(calldataGas('0x00ff00ff01'), 4n + 16n + 4n + 16n + 16n);
  assert.equal(calldataGas('0x'), 0n);
});
