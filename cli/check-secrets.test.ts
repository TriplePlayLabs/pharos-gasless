import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, toHex } from 'viem';

import { allowlist, envKeys, historyLines, scan } from './check-secrets.ts';

// Derived at run time so the repository holds no key-like literal.
const KEY = keccak256(toHex('check-secrets test key')).slice(2);

test('envKeys reads export, quotes and trailing comments, and counts lines it cannot parse', () => {
  const text = [
    `A_PRIVATE_KEY=0x${KEY}`,
    `export B_PRIVATE_KEY="${KEY}"`,
    `C_PRIVATE_KEY='0x${KEY}'  # main key`,
    'D_PRIVATE_KEY=',
    'E_PRIVATE_KEY=not-hex',
    'OTHER=1',
  ].join('\n');
  const { keys, unparsed } = envKeys(text);
  assert.equal(keys.length, 3);
  assert.equal(unparsed, 1);
});

test('historyLines keeps only added lines, with commit and file', () => {
  const patch = ['commit 0123456789abcdef', '+++ b/src/a.ts', '+added', '-removed', ' context'].join('\n');
  assert.deepEqual(historyLines(patch), [{ where: '0123456789ab src/a.ts', file: 'src/a.ts', text: 'added' }]);
});

test('scan flags key assignments and unknown 64-hex values, but not recorded or allowlisted ones', () => {
  const lines = [
    { where: 'c1 docs/x.md', file: 'docs/x.md', text: `tx 0x${KEY}` },
    { where: 'c2 evidence/v.json', file: 'evidence/v.json', text: `"hash": "0x${'ab'.repeat(32)}"` },
    { where: 'c3 cfg', file: 'cfg', text: `SOME_PRIVATE_KEY: '${'cd'.repeat(32)}'` },
  ];
  const { assignments, unknown } = scan(lines, new Set());
  assert.equal(assignments.length, 1);
  assert.equal(unknown.length, 2);
  assert.equal(unknown[0]?.where, 'c1 docs/x.md');
  assert.doesNotMatch(JSON.stringify(unknown), new RegExp(KEY));
  assert.equal(scan(lines, allowlist(`0x${KEY} # reviewed\n0x${'cd'.repeat(32)}`)).unknown.length, 0);
});
