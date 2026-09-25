import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEnvironmentContext, parseLocalContext, scenarioScope, scenarioKey,
  assertCurrentContext,
} from '../src/modules/foundation/context.ts';
import {
  virtualAccount, simulatedAsset, localRound, mockTransaction, referenceKey,
} from '../src/modules/foundation/references.ts';

const fixture = (patch = {}) => ({
  mode: 'local-mock', environmentId: 'test-local', schemaVersion: 1,
  scenarioId: 'precision-fixture', scenarioRevision: 0, clockRevision: 0, ...patch,
});
const invalid = (fn, code = 'INVALID_INPUT') => assert.throws(fn, { code });

test('FT01: environment parsing is explicit and never defaults to a real network', () => {
  for (const mode of ['demo', 'local-mock', 'testnet']) {
    assert.equal(parseEnvironmentContext({ mode, environmentId: 'test', schemaVersion: 1 }).mode, mode);
  }
  for (const mode of [undefined, '', 'mainnet', 'LOCAL-MOCK', false]) {
    invalid(() => parseEnvironmentContext({ mode, environmentId: 'test', schemaVersion: 1 }));
  }
  invalid(() => parseEnvironmentContext({ mode: 'demo', environmentId: 'test', schemaVersion: 2 }), 'UNSUPPORTED_SCHEMA');
});

test('FT01: local contexts reject demo/testnet and invented chain identity', () => {
  for (const patch of [{ mode: 'demo' }, { mode: 'testnet' }, { chainId: 1 }, { contractAddress: '0x123' }]) {
    invalid(() => parseLocalContext(fixture(patch)));
  }
  for (const input of [null, undefined, [], 'local-mock', 1]) invalid(() => parseLocalContext(input));
});

test('FT01: opaque IDs and revisions are validated without coercion', () => {
  for (const value of ['', ' ', ' padded', 'bad\nvalue', 10, {}, 'x'.repeat(129)]) {
    invalid(() => parseLocalContext(fixture({ scenarioId: value })));
  }
  for (const value of [-1, 0.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const field of ['scenarioRevision', 'clockRevision']) invalid(() => parseLocalContext(fixture({ [field]: value })));
  }
  assert.equal(parseLocalContext(fixture({ scenarioRevision: Number.MAX_SAFE_INTEGER })).scenarioRevision, Number.MAX_SAFE_INTEGER);
});

test('FT01: parsed contexts are independent immutable snapshots', () => {
  const input = fixture();
  const parsed = parseLocalContext(input);
  input.scenarioId = 'changed';
  assert.equal(parsed.scenarioId, 'precision-fixture');
  assert.ok(Object.isFrozen(parsed));
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), fixture());
});

test('FT01: keys isolate environment, scenario and reset revision but not clock ticks', () => {
  const key = scenarioKey(scenarioScope(parseLocalContext(fixture())));
  for (const patch of [{ environmentId: 'other' }, { scenarioId: 'other' }, { scenarioRevision: 1 }]) {
    assert.notEqual(scenarioKey(scenarioScope(parseLocalContext(fixture(patch)))), key);
  }
  assert.equal(scenarioKey(scenarioScope(parseLocalContext(fixture({ clockRevision: 1 })))), key);
  // A delimiter inside an opaque ID cannot collide with a different tuple.
  assert.notEqual(
    scenarioKey(scenarioScope(parseLocalContext(fixture({ environmentId: 'a:b', scenarioId: 'c' })))),
    scenarioKey(scenarioScope(parseLocalContext(fixture({ environmentId: 'a', scenarioId: 'b:c' })))),
  );
});

test('FT01: stale requests fail after clock advancement or scenario reset', () => {
  const current = parseLocalContext(fixture());
  assert.doesNotThrow(() => assertCurrentContext(current, fixture()));
  for (const patch of [{ environmentId: 'other' }, { scenarioId: 'other' }, { scenarioRevision: 1 }, { clockRevision: 1 }]) {
    invalid(() => assertCurrentContext(current, fixture(patch)), 'CONTEXT_MISMATCH');
  }
});

test('FT01: account, asset, round and mock receipt IDs have separate namespaces', () => {
  const scope = scenarioScope(parseLocalContext(fixture()));
  const refs = [
    virtualAccount(scope, 'same-id'),
    simulatedAsset(scope, { assetId: 'same-id', symbol: 'TEST', decimals: 6 }),
    localRound(scope, 'same-id', 'rules-v1'),
    mockTransaction(scope, 'same-id'),
  ];
  assert.equal(new Set(refs.map(referenceKey)).size, 4);
  for (const ref of refs) {
    assert.ok(Object.isFrozen(ref));
    assert.ok(Object.isFrozen(ref.scope));
    assert.equal('address' in ref, false);
    assert.equal('hash' in ref, false);
    assert.equal('explorerUrl' in ref, false);
  }
  assert.equal(refs[0].kind, 'virtual-account');
  assert.equal(refs[1].origin, 'simulated');
  assert.equal(refs[3].kind, 'mock-transaction');
});

test('FT01: same round number cannot cross rule versions or scenario revisions', () => {
  const scope = scenarioScope(parseLocalContext(fixture()));
  const key = referenceKey(localRound(scope, '402', 'rules-v1'));
  assert.notEqual(referenceKey(localRound(scope, '402', 'rules-v2')), key);
  assert.notEqual(referenceKey(localRound({ ...scope, scenarioRevision: 1 }, '402', 'rules-v1')), key);
  invalid(() => referenceKey({ ...mockTransaction(scope, 'tx-1'), kind: 'chain-transaction' }));
});

test('FT02: asset definitions reject invalid decimals and unexpected real-network fields', () => {
  const scope = scenarioScope(parseLocalContext(fixture()));
  for (const decimals of [-1, 1.5, 256, '6', NaN]) {
    invalid(() => simulatedAsset(scope, { assetId: 'test-asset', symbol: 'TEST', decimals }));
  }
  invalid(() => simulatedAsset(scope, { assetId: 'test-asset', symbol: 'TEST', decimals: 6, address: '0x123' }));
  invalid(() => virtualAccount({ ...scope, mode: 'testnet' }, 'alice'));
});

test('review regression: parsers reject inherited state, accessors and hidden unexpected fields', () => {
  invalid(() => parseLocalContext(Object.create(fixture())));
  const accessor = fixture();
  let invoked = false;
  Object.defineProperty(accessor, 'scenarioId', { get() { invoked = true; return 'test'; } });
  invalid(() => parseLocalContext(accessor));
  assert.equal(invoked, false);
  invalid(() => parseLocalContext({ ...fixture(), [Symbol('unexpected')]: true }));
  invalid(() => parseLocalContext(Object.defineProperty(fixture(), 'privateKey', { value: 'test-secret' })));
});

test('review regression: validation errors do not echo supplied secret-like values', () => {
  const secret = 'test-secret-do-not-echo';
  assert.throws(() => parseLocalContext({ ...fixture(), privateKey: secret }), (error) => {
    assert.equal(error.code, 'INVALID_INPUT');
    assert.equal(String(error).includes(secret), false);
    return true;
  });
});
