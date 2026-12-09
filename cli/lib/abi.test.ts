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

test('REASONS lists the Reason enum of v2 in order, and v1 is its prefix', () => {
  const reasons = (file: string): string[] =>
    (/enum Reason \{([^}]*)\}/.exec(readFileSync(file, 'utf8'))?.[1] ?? '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean);
  assert.deepEqual(reasons('src/v2/QuotaGuardSponsorV2.sol'), [...REASONS]);
  const v1 = reasons('src/QuotaGuardSponsor.sol');
  assert.deepEqual(v1, REASONS.slice(0, v1.length));
});
