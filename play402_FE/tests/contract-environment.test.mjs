import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';

const source = await readFile(new URL('../src/config/contracts.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
  fileName: 'contracts.ts',
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

function loadConfig(env = {}) {
  const exports = {};
  vm.runInNewContext(code, {
    exports, process: { env },
    console: { warn() { throw Error('Unexpected configuration warning'); } },
    fetch() { throw Error('External requests are forbidden in this test'); },
  }, { filename: 'contracts.ts', timeout: 2000 });
  return exports;
}

function assertKey(env, expected) {
  assert.ok(loadConfig(env).CONTRACT_CONFIG.onchainKitApiKey === expected,
    'Unexpected public key configuration (value redacted)');
}

test('OnchainKit configuration reads the supplied public environment value exactly', () => {
  assertKey({ NEXT_PUBLIC_ONCHAINKIT_API_KEY: 'test-public-value' }, 'test-public-value');
});

test('missing public OnchainKit configuration has no embedded key fallback', () => {
  assertKey({}, '');
});

test('an explicitly empty public OnchainKit value stays empty', () => {
  assertKey({ NEXT_PUBLIC_ONCHAINKIT_API_KEY: '' }, '');
});

test('server-only credentials are not used as a public OnchainKit fallback', () => {
  assertKey({ CDP_API_KEY_SECRET: 'test-server-value', PRIVATE_KEY: 'test-private-value',
    ONCHAINKIT_API_KEY: 'test-server-only-value' }, '');
});

test('changing the public OnchainKit value leaves all other chain and payment configuration unchanged', () => {
  for (const dev of ['true', 'false', undefined]) {
    const left = loadConfig({ NEXT_PUBLIC_DEV: dev, NEXT_PUBLIC_ONCHAINKIT_API_KEY: 'test-first-value' });
    const right = loadConfig({ NEXT_PUBLIC_DEV: dev, NEXT_PUBLIC_ONCHAINKIT_API_KEY: 'test-second-value' });
    const withoutKey = config => Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'onchainKitApiKey'));
    assert.deepEqual(withoutKey(left.CONTRACT_CONFIG), withoutKey(right.CONTRACT_CONFIG));
    assert.equal(left.CONTRACT_CONFIG.chain, dev === 'true' ? 'base-sepolia' : 'base');
    assert.deepEqual(JSON.parse(JSON.stringify(left.getChainConfig('base-sepolia'))),
      JSON.parse(JSON.stringify(right.getChainConfig('base-sepolia'))));
    assert.deepEqual(JSON.parse(JSON.stringify(left.getChainConfig('base'))),
      JSON.parse(JSON.stringify(right.getChainConfig('base'))));
  }
});

test('the key uses a statically addressable public environment variable documented with a placeholder', async () => {
  assert.ok(/onchainKitApiKey:\s*process\.env\.NEXT_PUBLIC_ONCHAINKIT_API_KEY\s*\?\?\s*["']{2}/.test(source));
  const example = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.ok(/^NEXT_PUBLIC_ONCHAINKIT_API_KEY=your_api_key_here$/m.test(example));
});
