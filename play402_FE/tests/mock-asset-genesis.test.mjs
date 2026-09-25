import assert from 'node:assert/strict';
import test from 'node:test';
import { StoredAssetGenesis, parseAssetInitialization, assetGenesisKey, balanceFromView } from '../src/adapters/mock/asset-genesis.ts';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { virtualAccount, simulatedAsset } from '../src/modules/foundation/references.ts';
import { captureJson } from '../src/adapters/mock/values.ts';
import { assetScope, assetInitialization } from './asset-fixtures.mjs';

const setup = (scope = assetScope()) => {
  const store = new MemorySnapshotStore();
  return { scope, store, ledger: new StoredAssetGenesis(store, scope) };
};
const query = (scope, accountId = 'alice', assetId = 'six') => ({ account: virtualAccount(scope, accountId),
  asset: simulatedAsset(scope, assetInitialization().assets.find(a => a.assetId === assetId)) });

test('asset initialization preserves exact explicit amounts, definitions and per-asset totals', () => {
  const { ledger, scope } = setup();
  const { created, state } = ledger.initialize(assetInitialization());
  assert.equal(created, true);
  assert.equal(state.executionKind, 'initial-balances-only');
  assert.equal(state.revision, 0);
  assert.equal(state.accounts.length, 2);
  assert.equal(state.assets.length, 2);
  assert.equal(state.balances.length, 4);
  assert.deepEqual(state.totals.map(r => [r.asset.assetId, r.amountAtoms]), [['eighteen', '9007199254740993123456800'], ['six', '1234567']]);
  const balance = balanceFromView(state, query(scope));
  assert.equal(balance.amountAtoms, '1234567');
  assert.equal(balance.sourceInitializationId, 'initial-one');
  assert.deepEqual(balance.account.scope, scope);
  assert.equal(state.initialization.initializedAtMs, 1000);
  assert.equal(state.initialization.inputDigest, captureJson(parseAssetInitialization(assetInitialization())).digest);
});

test('identical and reordered initialization retries do not add balances or advance revision', () => {
  const { ledger, store, scope } = setup();
  const original = ledger.initialize(assetInitialization()).state;
  const before = store.checkpoints(scope);
  const retry = assetInitialization();
  retry.accounts.reverse(); retry.assets.reverse(); retry.balances.reverse();
  assert.deepEqual(ledger.initialize(retry), { created: false, state: original });
  assert.deepEqual(store.checkpoints(scope), before);
});

test('changed initialization identifier, time, amount or asset precision cannot overwrite the original', () => {
  for (const change of [x => x.initializationId = 'different', x => x.initializedAtMs++,
    x => x.balances[0].amountAtoms = '1', x => x.assets[0].decimals = 18, x => x.assets[0].symbol = 'DIFFERENT']) {
    const { ledger, store, scope } = setup(); ledger.initialize(assetInitialization());
    const before = store.checkpoints(scope); const input = assetInitialization(); change(input);
    assert.throws(() => ledger.initialize(input), { code: 'COMMAND_CONFLICT' });
    assert.deepEqual(store.checkpoints(scope), before);
  }
});

test('missing scenario is not a zero balance and does not initialize during a query', () => {
  const { ledger, store, scope } = setup();
  assert.throws(() => ledger.read(), { code: 'NOT_FOUND' });
  assert.deepEqual(store.checkpoints(scope), []);
});

test('explicit zero is distinct from an unknown account or unknown asset', () => {
  const { ledger, scope } = setup(); const state = ledger.initialize(assetInitialization()).state;
  assert.equal(balanceFromView(state, query(scope, 'bob')).amountAtoms, '0');
  assert.throws(() => balanceFromView(state, query(scope, 'nobody')), { code: 'NOT_FOUND' });
  const missing = { ...query(scope), asset: simulatedAsset(scope, { assetId: 'missing', symbol: 'TEST', decimals: 6 }) };
  assert.throws(() => balanceFromView(state, missing), { code: 'NOT_FOUND' });
});

test('every declared account and asset pair requires an explicit initial amount, including zero', () => {
  for (const change of [x => x.balances.pop(), x => delete x.balances[0].amountAtoms, x => x.balances = []]) {
    const { ledger, store, scope } = setup(); const input = assetInitialization(); change(input);
    assert.throws(() => ledger.initialize(input), { code: 'INVALID_INPUT' });
    assert.deepEqual(store.checkpoints(scope), []);
  }
});

test('duplicate accounts, assets and account-asset balances are rejected instead of merged', () => {
  for (const field of ['accounts', 'assets', 'balances']) {
    const input = assetInitialization(); input[field].push(structuredClone(input[field][0]));
    assert.throws(() => parseAssetInitialization(input), { code: 'INVALID_INPUT' });
  }
});

test('balances cannot reference undeclared accounts or assets', () => {
  for (const field of ['accountId', 'assetId']) {
    const input = assetInitialization(); input.balances[0][field] = 'unknown';
    assert.throws(() => parseAssetInitialization(input), { code: 'INVALID_INPUT' });
  }
});

test('amounts never coerce numbers, negative values, exponent notation or leading zeroes', () => {
  for (const amount of [1, -1, '-1', '1.2', '1e6', '01', '+1', ' 1', '', null]) {
    const input = assetInitialization(); input.balances[0].amountAtoms = amount;
    assert.throws(() => parseAssetInitialization(input), { code: 'INVALID_INPUT' });
  }
});

test('definitions and metadata are explicit; real-network fields and derived balances cannot be supplied', () => {
  for (const change of [x => delete x.initializationId, x => delete x.initializedAtMs, x => delete x.accounts,
    x => delete x.assets[0].decimals, x => x.assets[0].decimals = 256, x => x.accounts[0].address = 'private-value',
    x => x.assets[0].chainId = 1, x => x.totals = [], x => x.mode = 'testnet']) {
    const input = assetInitialization(); change(input);
    assert.throws(() => parseAssetInitialization(input), error => error.code === 'INVALID_INPUT' && !error.message.includes('private-value'));
  }
});

test('query rejects cross-scope references and mismatched precision or metadata', () => {
  const { ledger, scope } = setup(); const state = ledger.initialize(assetInitialization()).state;
  for (const other of [assetScope('other'), assetScope(undefined, { environmentId: 'other' }), assetScope(undefined, { scenarioRevision: 1 })]) {
    assert.throws(() => balanceFromView(state, { ...query(scope), account: virtualAccount(other, 'alice') }), { code: 'CONTEXT_MISMATCH' });
    assert.throws(() => balanceFromView(state, { ...query(scope), asset: query(other).asset }), { code: 'CONTEXT_MISMATCH' });
  }
  for (const extra of [{ decimals: 18 }, { symbol: 'WRONG' }]) {
    assert.throws(() => balanceFromView(state, { ...query(scope), asset: { ...query(scope).asset, ...extra } }), { code: 'ASSET_MISMATCH' });
  }
});

test('input and output are detached and deeply frozen', () => {
  const { ledger } = setup(); const input = assetInitialization();
  const saved = ledger.initialize(input).state;
  input.accounts[0].accountId = 'changed'; input.balances[0].amountAtoms = '999';
  assert.throws(() => saved.balances[0].amountAtoms = '999', TypeError);
  assert.throws(() => saved.accounts.push({}), TypeError);
  assert.throws(() => saved.assets[0].decimals = 7, TypeError);
  assert.deepEqual(ledger.read(), saved);
});

test('accessors, sparse slots, custom iterators and hidden payload fields are not executed', () => {
  let calls = 0;
  const inputs = [assetInitialization(), assetInitialization(), assetInitialization(), assetInitialization()];
  Object.defineProperty(inputs[0].balances[0], 'amountAtoms', { get() { calls++; return '1'; }, enumerable: true });
  delete inputs[1].balances[0];
  inputs[2].accounts[Symbol.iterator] = () => { calls++; return [][Symbol.iterator](); };
  Object.defineProperty(inputs[3], 'hidden', { value: 'private-value' });
  for (const input of inputs) assert.throws(() => parseAssetInitialization(input), { code: 'INVALID_INPUT' });
  assert.equal(calls, 0);
});

test('0, 6, 18 and 255 decimal definitions remain distinct without product defaults', () => {
  for (const decimals of [0, 6, 18, 255]) {
    const { ledger, scope } = setup(); const input = assetInitialization(); input.assets[0].decimals = decimals;
    const state = ledger.initialize(input).state;
    assert.equal(balanceFromView(state, { account: virtualAccount(scope, 'alice'), asset: simulatedAsset(scope, input.assets[0]) }).amountAtoms, '1234567');
  }
});

test('explicit empty inventory is valid but cannot synthesize an account or asset balance', () => {
  const { ledger, scope } = setup();
  const state = ledger.initialize({ initializationId: 'empty', initializedAtMs: 0, accounts: [], assets: [], balances: [] }).state;
  assert.deepEqual(state.totals, []);
  assert.throws(() => balanceFromView(state, query(scope)), { code: 'NOT_FOUND' });
});

test('an interrupted first write leaves no initialization or partial asset balances', () => {
  const { ledger, store, scope } = setup(); store.interruptNextCommit();
  assert.throws(() => ledger.initialize(assetInitialization()), { code: 'COMMIT_INTERRUPTED' });
  assert.deepEqual(store.checkpoints(scope), []);
  assert.equal(ledger.initialize(assetInitialization()).created, true);
});

test('reopening a new store derives balances and totals from the original initialization record', () => {
  const { ledger, store, scope } = setup(); const before = ledger.initialize(assetInitialization()).state;
  const reopened = new StoredAssetGenesis(new MemorySnapshotStore(JSON.parse(JSON.stringify(store.checkpoints(scope)))), scope);
  assert.deepEqual(reopened.read(), before);
  assert.equal(reopened.initialize(assetInitialization()).created, false);
});

test('valid outer checksum cannot disguise an unsupported ledger, changed revision or incomplete initialization', () => {
  for (const change of [x => x.value.executionKind = 'no-funds-test', x => x.value.schemaVersion = 2,
    x => x.revision = 1, x => x.value.initialization.balances.pop(), x => x.value.scope = assetScope('other'),
    x => x.value.initialization.totals = []]) {
    const { ledger, store, scope } = setup(); ledger.initialize(assetInitialization());
    const raw = structuredClone(store.checkpoints(scope)[0]); change(raw);
    raw.digest = captureJson({ schemaVersion: 1, key: raw.key, revision: raw.revision, valueDigest: captureJson(raw.value).digest }).digest;
    const reopened = new StoredAssetGenesis(new MemorySnapshotStore([raw]), scope);
    assert.throws(() => reopened.read());
    assert.throws(() => reopened.initialize(assetInitialization()));
  }
});

test('snapshot corruption and oversized inputs fail without replacement or partial records', () => {
  const { ledger, store, scope } = setup(); ledger.initialize(assetInitialization());
  const saved = store.checkpoints(scope)[0];
  const corrupt = new StoredAssetGenesis({ load: () => ({ ...saved, digest: 'bad' }), compareAndSwap: () => assert.fail('must not write') }, scope);
  assert.throws(() => corrupt.read(), { code: 'CHECKPOINT_INVALID' });
  const input = assetInitialization(); input.balances[0].amountAtoms = '9'.repeat(65537);
  assert.throws(() => parseAssetInitialization(input), { code: 'INVALID_INPUT' });
  assert.equal(assetGenesisKey(scope).namespace, 'asset-genesis');
});

test('testnet and demo scopes cannot initialize a local asset ledger', () => {
  for (const mode of ['demo', 'testnet']) assert.throws(() => new StoredAssetGenesis(new MemorySnapshotStore(), { ...assetScope(), mode }), { code: 'INVALID_INPUT' });
});

test('review: a noncanonical saved initialization is refused even when its checksum is valid', () => {
  const { ledger, store, scope } = setup(); ledger.initialize(assetInitialization());
  const raw = structuredClone(store.checkpoints(scope)[0]); raw.value.initialization.balances.reverse();
  raw.digest = captureJson({ schemaVersion: 1, key: raw.key, revision: 0, valueDigest: captureJson(raw.value).digest }).digest;
  const reopened = new StoredAssetGenesis(new MemorySnapshotStore([raw]), scope);
  assert.throws(() => reopened.read(), { code: 'CHECKPOINT_INVALID' });
  assert.throws(() => reopened.initialize(assetInitialization()), { code: 'CHECKPOINT_INVALID' });
});

test('review: query accessors and real-wallet substitutes are rejected without evaluation', () => {
  const { ledger, scope } = setup(); const state = ledger.initialize(assetInitialization()).state;
  let calls = 0; const input = query(scope);
  Object.defineProperty(input, 'account', { get() { calls++; return virtualAccount(scope, 'alice'); }, enumerable: true });
  assert.throws(() => balanceFromView(state, input), { code: 'INVALID_INPUT' });
  assert.equal(calls, 0);
  assert.throws(() => balanceFromView(state, { ...query(scope), account: { ...query(scope).account, kind: 'wallet' } }), { code: 'INVALID_INPUT' });
  assert.throws(() => balanceFromView(state, { ...query(scope), asset: { ...query(scope).asset, origin: 'chain' } }), { code: 'INVALID_INPUT' });
});

test('review: wrapper-size rejection leaves no record even if the input itself passes validation', () => {
  const { ledger, store, scope } = setup();
  const input = assetInitialization();
  const size = Buffer.byteLength(captureJson(input).canonical);
  input.balances[0].amountAtoms = '9'.repeat(input.balances[0].amountAtoms.length + 65536 - size);
  assert.equal(Buffer.byteLength(captureJson(parseAssetInitialization(input)).canonical), 65536);
  assert.throws(() => ledger.initialize(input), { code: 'INVALID_INPUT' });
  assert.deepEqual(store.checkpoints(scope), []);
});
