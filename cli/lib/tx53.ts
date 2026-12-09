// Pharos native sponsored transactions (EIP-2718 type 0x53): encoding, both signing digests,
// signing and decoding. Follows the Sponsored Transactions proposal (PharosNetwork/pharos-proposal).
import {
  concatHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  keccak256,
  recoverAddress,
  serializeSignature,
  toRlp,
  type Address,
  type Hex,
} from 'viem';
import { sign } from 'viem/accounts';

export const TX_TYPE = 0x53;
const TX_TYPE_HEX: Hex = '0x53';
const PAYER_AUTHORIZATION_MAGIC: Hex = '0x00';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const UINT64_MAX = 2n ** 64n - 1n;
const UINT256_MAX = 2n ** 256n - 1n;

export interface AccessListEntry {
  readonly address: Address;
  readonly storageKeys: readonly Hex[];
}

/** The unsigned fields of a 0x53 transaction. `to: null` is contract creation. */
export interface SponsoredTxFields {
  readonly chainId: bigint;
  readonly nonce: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  readonly to: Address | null;
  readonly value: bigint;
  readonly data: Hex;
  readonly accessList: readonly AccessListEntry[];
  readonly payer: Address;
  readonly payerData: Hex;
}

export interface SenderSignature {
  readonly yParity: 0 | 1;
  readonly r: bigint;
  readonly s: bigint;
}

export interface SignedSponsoredTx extends SponsoredTxFields {
  readonly signature: SenderSignature;
  readonly sender: Address;
  readonly raw: Hex;
  readonly hash: Hex;
}

type RlpItem = Hex | readonly RlpItem[];

/** Canonical RLP scalar: minimal big-endian bytes, zero is the empty string. */
export function rlpInt(value: bigint): Hex {
  if (value < 0n) throw new Error(`cannot RLP-encode a negative integer: ${value}`);
  if (value === 0n) return '0x';
  const hex = value.toString(16);
  return `0x${hex.length % 2 === 0 ? hex : `0${hex}`}`;
}

function rlpAccessList(list: readonly AccessListEntry[]): RlpItem[] {
  return list.map((e) => [getAddress(e.address).toLowerCase() as Hex, e.storageKeys.map((k) => k)]);
}

function assertFields(tx: SponsoredTxFields): void {
  for (const [name, v] of [
    ['chainId', tx.chainId],
    ['nonce', tx.nonce],
    ['maxPriorityFeePerGas', tx.maxPriorityFeePerGas],
    ['maxFeePerGas', tx.maxFeePerGas],
    ['gasLimit', tx.gasLimit],
  ] as const) {
    if (v < 0n || v > UINT64_MAX) throw new Error(`${name} must fit an unsigned 64-bit integer`);
  }
  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas) throw new Error('maxFeePerGas must be >= maxPriorityFeePerGas');
  if (hexToBigInt(tx.payer) === 0n) throw new Error('payer must not be the zero address');
  if (tx.value < 0n || tx.value > UINT256_MAX) throw new Error('value must fit an unsigned 256-bit integer');
}

function unsignedList(tx: SponsoredTxFields): RlpItem[] {
  return [
    rlpInt(tx.chainId),
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
    tx.to === null ? '0x' : (getAddress(tx.to).toLowerCase() as Hex),
    rlpInt(tx.value),
    tx.data,
    rlpAccessList(tx.accessList),
    getAddress(tx.payer).toLowerCase() as Hex,
    tx.payerData,
  ];
}

/** keccak256(0x53 ‖ rlp([chain_id … payer, payer_data])): what the sender signs. */
export function senderDigest(tx: SponsoredTxFields): Hex {
  assertFields(tx);
  return keccak256(concatHex([TX_TYPE_HEX, toRlp(unsignedList(tx) as never)]));
}

/** keccak256(0x53 ‖ 0x00 ‖ rlp([chain_id, sender, nonce, tip, max_fee, gas_limit])): what an EOA payer signs. */
export function payerDigest(tx: SponsoredTxFields, sender: Address): Hex {
  const list: RlpItem[] = [
    rlpInt(tx.chainId),
    getAddress(sender).toLowerCase() as Hex,
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
  ];
  return keccak256(concatHex([TX_TYPE_HEX, PAYER_AUTHORIZATION_MAGIC, toRlp(list as never)]));
}

function assertLowS(sig: SenderSignature): void {
  if (sig.r === 0n || sig.r >= SECP256K1_N) throw new Error('signature r out of range');
  if (sig.s === 0n || sig.s > SECP256K1_N / 2n) throw new Error('signature s must be in the lower half (EIP-2)');
}

/** Serializes fields plus the sender signature into the 0x53 envelope. */
export function serializeSponsoredTx(tx: SponsoredTxFields, sig: SenderSignature): Hex {
  assertFields(tx);
  assertLowS(sig);
  const list: RlpItem[] = [...unsignedList(tx), rlpInt(BigInt(sig.yParity)), rlpInt(sig.r), rlpInt(sig.s)];
  return concatHex([TX_TYPE_HEX, toRlp(list as never)]);
}

/** Signs a 0x53 transaction as the sender. A contract payer authorizes on-chain via willPay. */
export async function signSponsoredTx(tx: SponsoredTxFields, senderPrivateKey: Hex): Promise<SignedSponsoredTx> {
  const digest = senderDigest(tx);
  const sig = await sign({ hash: digest, privateKey: senderPrivateKey });
  const signature: SenderSignature = {
    yParity: sig.yParity === 1 ? 1 : 0,
    r: hexToBigInt(sig.r),
    s: hexToBigInt(sig.s),
  };
  const raw = serializeSponsoredTx(tx, signature);
  const sender = await recoverAddress({ hash: digest, signature: sig });
  return { ...tx, signature, sender, raw, hash: keccak256(raw) };
}

/** Builds the 65-byte EOA payer authorization r ‖ s ‖ y_parity (y_parity as 0x00 / 0x01). */
export async function signAsEoaPayer(tx: SponsoredTxFields, sender: Address, payerPrivateKey: Hex): Promise<Hex> {
  const sig = await sign({
    hash: payerDigest(tx, sender),
    privateKey: payerPrivateKey,
  });
  return concatHex([sig.r, sig.s, sig.yParity === 1 ? '0x01' : '0x00']);
}

function asHex(item: RlpItem | undefined, name: string): Hex {
  if (typeof item !== 'string') throw new Error(`field ${name} must be a byte string`);
  return item;
}

/** Canonical RLP integer: zero is the empty string, so any leading zero byte (including 0x00) is refused. */
function asInt(item: RlpItem | undefined, name: string, maxBytes = 32): bigint {
  const hex = asHex(item, name);
  if (hex.startsWith('0x00')) throw new Error(`field ${name} has a leading zero byte`);
  if ((hex.length - 2) / 2 > maxBytes) throw new Error(`field ${name} is longer than ${maxBytes} bytes`);
  return hex === '0x' ? 0n : hexToBigInt(hex);
}

function asAddress(item: RlpItem | undefined, name: string): Address {
  const hex = asHex(item, name);
  if (hex.length !== 42) throw new Error(`field ${name} must be 20 bytes`);
  return getAddress(hex);
}

/** Decodes a 0x53 envelope and recovers the sender. Rejects anything but exactly 14 fields. */
export async function decodeSponsoredTx(raw: Hex): Promise<SignedSponsoredTx> {
  if (!raw.toLowerCase().startsWith('0x53')) throw new Error('not a 0x53 transaction');
  const fields = fromRlp(`0x${raw.slice(4)}`) as unknown as RlpItem[];
  if (!Array.isArray(fields) || fields.length !== 14) {
    throw new Error(`expected 14 RLP fields, got ${Array.isArray(fields) ? fields.length : 'a byte string'}`);
  }
  const accessRaw = fields[8];
  if (!Array.isArray(accessRaw)) throw new Error('access_list must be a list');
  const toHex = asHex(fields[5], 'to');
  const tx: SponsoredTxFields = {
    chainId: asInt(fields[0], 'chain_id'),
    nonce: asInt(fields[1], 'nonce'),
    maxPriorityFeePerGas: asInt(fields[2], 'max_priority_fee_per_gas'),
    maxFeePerGas: asInt(fields[3], 'max_fee_per_gas'),
    gasLimit: asInt(fields[4], 'gas_limit'),
    to: toHex === '0x' ? null : asAddress(toHex, 'to'),
    value: asInt(fields[6], 'value'),
    data: asHex(fields[7], 'data'),
    accessList: (accessRaw as RlpItem[]).map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) {
        throw new Error('malformed access_list entry');
      }
      return {
        address: asAddress(entry[0], 'access_list.address'),
        storageKeys: (entry[1] as RlpItem[]).map((k) => {
          const key = asHex(k, 'access_list.storage_key');
          if (key.length !== 66) throw new Error('access_list storage keys must be 32 bytes');
          return key;
        }),
      };
    }),
    payer: asAddress(fields[9], 'payer'),
    payerData: asHex(fields[10], 'payer_data'),
  };
  const yParity = asInt(fields[11], 'y_parity');
  if (yParity !== 0n && yParity !== 1n) throw new Error('y_parity must be 0 or 1');
  const signature: SenderSignature = {
    yParity: yParity === 1n ? 1 : 0,
    r: asInt(fields[12], 'r'),
    s: asInt(fields[13], 's'),
  };
  assertLowS(signature);
  const sender = await recoverAddress({
    hash: senderDigest(tx),
    signature: serializeSignature({
      r: rlpPad32(signature.r),
      s: rlpPad32(signature.s),
      yParity: signature.yParity,
    }),
  });
  return { ...tx, signature, sender, raw, hash: keccak256(raw) };
}

/** Recovers the EOA payer from a 65-byte r ‖ s ‖ y_parity authorization. */
export async function recoverEoaPayer(tx: SponsoredTxFields, sender: Address): Promise<Address> {
  const data = tx.payerData;
  if (data.length !== 2 + 65 * 2) throw new Error('EOA payer_data must be exactly 65 bytes');
  const yByte = data.slice(130, 132);
  if (yByte !== '00' && yByte !== '01') throw new Error('payer y_parity must be 0x00 or 0x01');
  const r = hexToBigInt(`0x${data.slice(2, 66)}`);
  const s = hexToBigInt(`0x${data.slice(66, 130)}`);
  assertLowS({ yParity: 0, r, s });
  return recoverAddress({
    hash: payerDigest(tx, sender),
    signature: serializeSignature({
      r: rlpPad32(r),
      s: rlpPad32(s),
      yParity: yByte === '01' ? 1 : 0,
    }),
  });
}

function rlpPad32(v: bigint): Hex {
  return `0x${v.toString(16).padStart(64, '0')}`;
}
