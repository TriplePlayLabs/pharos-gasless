import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { concatHex, fromRlp, keccak256, toRlp, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import {
  decodeSponsoredTx,
  payerDigest,
  recoverEoaPayer,
  senderDigest,
  serializeSponsoredTx,
  signAsEoaPayer,
  signSponsoredTx,
  type SponsoredTxFields,
} from './tx53.ts';

// Test vector from the Sponsored Transactions proposal, "Test Cases".
const VECTOR = {
  sender: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
  payer: '0x1563915e194D8CfBA1943570603F7606A3115508',
  payerDigest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143',
  payerData:
    '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00',
  senderDigest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761',
  signed:
    '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb',
  hash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe',
} as const;

const VECTOR_FIELDS: SponsoredTxFields = {
  chainId: 1337n,
  nonce: 0n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 10n,
  gasLimit: 50_000n,
  to: null,
  value: 0n,
  data: '0x6000',
  accessList: [],
  payer: VECTOR.payer,
  payerData: VECTOR.payerData,
};

describe('0x53 encoding against the proposal test vector', () => {
  it('computes the sender digest', () => {
    assert.equal(senderDigest(VECTOR_FIELDS), VECTOR.senderDigest);
  });

  it('computes the EOA payer digest', () => {
    assert.equal(payerDigest(VECTOR_FIELDS, VECTOR.sender), VECTOR.payerDigest);
  });

  it('decodes the signed transaction, recovers sender and payer, and re-encodes it byte for byte', async () => {
    const tx = await decodeSponsoredTx(VECTOR.signed);
    assert.equal(tx.sender, VECTOR.sender);
    assert.equal(tx.payer, VECTOR.payer);
    assert.equal(tx.to, null);
    assert.equal(tx.data, '0x6000');
    assert.equal(tx.chainId, 1337n);
    assert.equal(tx.gasLimit, 50_000n);
    assert.equal(await recoverEoaPayer(tx, tx.sender), VECTOR.payer);
    assert.equal(serializeSponsoredTx(tx, tx.signature), VECTOR.signed);
    assert.equal(tx.hash, VECTOR.hash);
    assert.equal(keccak256(VECTOR.signed), VECTOR.hash);
  });
});

describe('0x53 signing', () => {
  const senderKey = generatePrivateKey();
  const payerKey = generatePrivateKey();
  const base: SponsoredTxFields = {
    chainId: 688_689n,
    nonce: 7n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 1_000_000_000n,
    gasLimit: 120_000n,
    to: '0x000000000000000000000000000000000000dEaD',
    value: 0n,
    data: '0xdeadbeef',
    accessList: [
      {
        address: '0x0000000000000000000000000000000000000001',
        storageKeys: ['0x0000000000000000000000000000000000000000000000000000000000000002'],
      },
    ],
    payer: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
    payerData: '0x',
  };

  it('round-trips a signed transaction and recovers the sender', async () => {
    const signed = await signSponsoredTx(base, senderKey);
    const decoded = await decodeSponsoredTx(signed.raw);
    assert.equal(decoded.sender, privateKeyToAddress(senderKey));
    assert.equal(decoded.hash, signed.hash);
    assert.deepEqual(decoded.accessList, base.accessList);
    assert.equal(decoded.payerData, '0x');
  });

  it('round-trips many signatures, including r or s with leading zero bytes', async () => {
    for (let nonce = 0n; nonce < 64n; nonce++) {
      const signed = await signSponsoredTx({ ...base, nonce }, senderKey);
      const decoded = await decodeSponsoredTx(signed.raw);
      assert.equal(decoded.raw, signed.raw);
      assert.equal(decoded.sender, privateKeyToAddress(senderKey));
    }
  });

  it('binds payer and payer_data into the sender digest', () => {
    const d0 = senderDigest(base);
    assert.notEqual(senderDigest({ ...base, payerData: '0x01' }), d0);
    assert.notEqual(senderDigest({ ...base, payer: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356' }), d0);
  });

  it('keeps the payer digest independent of to, value, data and access list', () => {
    const sender = privateKeyToAddress(senderKey);
    const p0 = payerDigest(base, sender);
    const changedCall = { ...base, to: null, value: 5n, data: '0x' as Hex, accessList: [] };
    assert.equal(payerDigest(changedCall, sender), p0);
    assert.notEqual(senderDigest(changedCall), senderDigest(base));
    assert.notEqual(payerDigest({ ...base, gasLimit: 120_001n }, sender), p0);
    assert.notEqual(payerDigest({ ...base, nonce: 8n }, sender), p0);
    assert.notEqual(payerDigest(base, privateKeyToAddress(payerKey)), p0);
  });

  it('separates the sender and payer signing domains', () => {
    const sender = privateKeyToAddress(senderKey);
    assert.notEqual(senderDigest(base), payerDigest(base, sender));
  });

  it('produces an EOA payer signature that recovers to the payer', async () => {
    const sender = privateKeyToAddress(senderKey);
    const payerData = await signAsEoaPayer(base, sender, payerKey);
    assert.equal((payerData.length - 2) / 2, 65);
    assert.equal(await recoverEoaPayer({ ...base, payerData }, sender), privateKeyToAddress(payerKey));
  });

  it('rejects payloads that are not exactly 14 fields', async () => {
    const fields = fromRlp(`0x${VECTOR.signed.slice(4)}`) as Hex[];
    const thirteen = concatHex(['0x53', toRlp(fields.slice(0, 13))]);
    const fifteen = concatHex(['0x53', toRlp([...fields, '0x'])]);
    await assert.rejects(decodeSponsoredTx(thirteen), /14 RLP fields/);
    await assert.rejects(decodeSponsoredTx(fifteen), /14 RLP fields/);
    await assert.rejects(decodeSponsoredTx('0x02c0'), /not a 0x53/);
  });

  it('rejects non-canonical integers, oversized values and trailing bytes', async () => {
    const fields = fromRlp(`0x${VECTOR.signed.slice(4)}`) as Hex[];
    const withField = (i: number, v: Hex): Hex => concatHex(['0x53', toRlp(fields.map((f, j) => (j === i ? v : f)))]);
    // Zero must be the empty string: 0x00 is a non-canonical zero.
    await assert.rejects(decodeSponsoredTx(withField(6, '0x00')), /leading zero byte/);
    await assert.rejects(decodeSponsoredTx(withField(1, '0x0001')), /leading zero byte/);
    // value is at most 256 bits.
    await assert.rejects(decodeSponsoredTx(withField(6, `0x01${'00'.repeat(32)}`)), /longer than 32 bytes/);
    await assert.rejects(decodeSponsoredTx(concatHex([VECTOR.signed, '0x00'])), /trailing/);
  });

  it('rejects a value above 2^256 - 1 when signing', () => {
    assert.throws(() => senderDigest({ ...base, value: 2n ** 256n }), /256-bit/);
  });

  it('rejects out-of-range fields before signing', () => {
    assert.throws(() => senderDigest({ ...base, gasLimit: 2n ** 64n }), /64-bit/);
    assert.throws(() => senderDigest({ ...base, maxPriorityFeePerGas: 2n * base.maxFeePerGas }), /maxFeePerGas/);
    assert.throws(() => senderDigest({ ...base, payer: '0x0000000000000000000000000000000000000000' }), /zero/);
  });
});
