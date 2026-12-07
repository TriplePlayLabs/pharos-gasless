import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { toEventSelector, toFunctionSelector, type AbiFunction, type AbiEvent } from 'viem';

import { artifact, counterAbi, quotaGuardAbi, REASONS, sponsorAbi } from './abi.ts';

// Needs `forge build`; the CLI's hand-written ABIs must match what the compiler produced.
const built = (file: string, name: string) => artifact(file, name).abi;

function selectors(abi: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const item of abi as readonly (AbiFunction | AbiEvent | { type: string })[]) {
    if (item.type === 'function') out.add(toFunctionSelector(item as AbiFunction));
    if (item.type === 'event') out.add(toEventSelector(item as AbiEvent));
  }
  return out;
}

test('every QuotaGuardSponsor entry in the CLI ABI exists in the Foundry build', () => {
  const compiled = selectors(built('QuotaGuardSponsor.sol', 'QuotaGuardSponsor'));
  for (const s of selectors(quotaGuardAbi)) assert.ok(compiled.has(s), `missing ${s}`);
});

test('every GaslessCounter entry in the CLI ABI exists in the Foundry build', () => {
  const compiled = selectors(built('GaslessCounter.sol', 'GaslessCounter'));
  for (const s of selectors(counterAbi)) assert.ok(compiled.has(s), `missing ${s}`);
});

test('willPay has the selector the protocol calls, which is also the ISponsor interface id', () => {
  const willPay = sponsorAbi.find((i) => i.type === 'function' && i.name === 'willPay');
  assert.ok(willPay);
  assert.equal(toFunctionSelector(willPay), '0x1e0cf379');
});

test('REASONS lists the Reason enum of the contract source, in order', () => {
  const source = readFileSync('src/QuotaGuardSponsor.sol', 'utf8');
  const body = /enum Reason \{([^}]*)\}/.exec(source)?.[1] ?? '';
  const names = body
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  assert.deepEqual(names, [...REASONS]);
});
