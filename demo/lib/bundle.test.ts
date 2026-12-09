import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { bundleClient } from './bundle.ts';

test('the browser bundle holds no server key, env access or key name', async () => {
  const js = await bundleClient();
  assert.ok(js.length > 10_000, 'bundle built');
  assert.doesNotMatch(js, /PRIVATE_KEY|process\.env|loadEnvFile/);
  // Every 64-hex value in .env (keys) must be absent from the bundle. Values are never printed.
  const envValues = existsSync('.env')
    ? [...readFileSync('.env', 'utf8').matchAll(/[0-9a-fA-F]{64}/g)].map((m) => m[0].toLowerCase())
    : [];
  const lower = js.toLowerCase();
  const leaked = envValues.filter((v) => lower.includes(v)).length;
  assert.equal(leaked, 0, `${leaked} value(s) from .env appear in the bundle`);
});
