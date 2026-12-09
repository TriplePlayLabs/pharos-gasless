import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkRpcUrl, errorText, redact } from './config.ts';

test('RPC URLs must be https and carry no credentials', () => {
  assert.equal(checkRpcUrl('https://rpc.example.com/v1/abc'), 'https://rpc.example.com/v1/abc');
  assert.throws(() => checkRpcUrl('http://rpc.example.com'), /https/);
  assert.throws(() => checkRpcUrl('https://user:pw@rpc.example.com'), /user or password/);
  assert.throws(() => checkRpcUrl('not a url'), /https/);
});

test('printed errors never contain the configured RPC URL or another URL on its host', () => {
  const before = process.env.PHAROS_RPC_URL;
  process.env.PHAROS_RPC_URL = 'https://rpc.example.com/v2/SECRETKEY123';
  try {
    const msg =
      'HTTP request failed.\nURL: https://rpc.example.com/v2/SECRETKEY123\nother https://rpc.example.com/v2/OTHER?k=1';
    const out = redact(msg);
    assert.doesNotMatch(out, /SECRETKEY123|OTHER/);
    assert.match(out, /<PHAROS_RPC_URL>/);
    assert.doesNotMatch(errorText(new Error(msg)), /SECRETKEY123/);
  } finally {
    if (before === undefined) delete process.env.PHAROS_RPC_URL;
    else process.env.PHAROS_RPC_URL = before;
  }
});
