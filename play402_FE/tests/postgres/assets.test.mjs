import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test, { before, after } from 'node:test';
import { createLocalPool, readLocalConfig, projectDirectory } from '../../src/server/local-pg/config.ts';
import { PersistentAssetRuntime } from '../../src/server/local-pg/asset-runtime.ts';
import { PersistentMarkerRuntime } from '../../src/server/local-pg/marker-runtime.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { scenarioKey } from '../../src/modules/foundation/context.ts';
import { virtualAccount, simulatedAsset } from '../../src/modules/foundation/references.ts';
import { captureJson } from '../../src/adapters/mock/values.ts';
import { assetScope, assetInitialization } from '../asset-fixtures.mjs';

const runId = randomUUID().slice(0, 8);
const scopeFor = (id, extra) => assetScope(`b8-${runId}-${id}`, extra);
const query = scope => ({ account: virtualAccount(scope, 'bob'), asset: simulatedAsset(scope, assetInitialization().assets[0]) });
let pool, owner, store, runtime;
before(async () => {
  pool = createLocalPool(await readLocalConfig());
  owner = createLocalPool(await readLocalConfig('owner'), 'owner');
  await pool.query('select 1 from play402_local_v1.migrations where version = 1');
  store = new PgScenarioStore(pool); runtime = new PersistentAssetRuntime(store);
});
after(async () => { await pool?.end(); await owner?.end(); });

test('asset PostgreSQL queries never turn missing scenarios into zero balances or create records', async () => {
  const scope = scopeFor('missing');
  await assert.rejects(runtime.inspect(scope), { code: 'NOT_FOUND' });
  await assert.rejects(runtime.balance(scope, query(scope)), { code: 'NOT_FOUND' });
  assert.deepEqual(await store.read(scope), []);
});

test('initial asset evidence and exact balances survive independent PostgreSQL connections', async () => {
  const scope = scopeFor('reopen'); const first = await runtime.initialize(scope, assetInitialization());
  assert.equal(first.created, true); assert.equal((await store.read(scope)).length, 1);
  assert.equal((await runtime.balance(scope, query(scope))).amountAtoms, '0');
  const nextPool = createLocalPool(await readLocalConfig());
  try {
    const next = new PersistentAssetRuntime(new PgScenarioStore(nextPool));
    assert.deepEqual(await next.inspect(scope), first.state);
    assert.deepEqual(await next.initialize(scope, assetInitialization()), { created: false, state: first.state });
    assert.equal((await next.balance(scope, query(scope))).sourceInitializationId, 'initial-one');
  } finally { await nextPool.end(); }
});

test('concurrent identical asset initialization across pools writes once without repeated credit', async () => {
  const scope = scopeFor('same-race'); const otherPool = createLocalPool(await readLocalConfig());
  try {
    const other = new PersistentAssetRuntime(new PgScenarioStore(otherPool));
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? runtime : other).initialize(scope, assetInitialization())));
    assert.equal(results.filter(x => x.created).length, 1);
    for (const result of results) assert.deepEqual(result.state, results[0].state);
    const rows = await store.read(scope); assert.equal(rows.length, 1); assert.equal(rows[0].revision, 0);
    assert.equal(results[0].state.totals.find(x => x.asset.assetId === 'six').amountAtoms, '1234567');
  } finally { await otherPool.end(); }
});

test('concurrent different asset initializations produce one complete winner and one conflict', async () => {
  const scope = scopeFor('different-race'); const different = assetInitialization();
  different.balances[0].amountAtoms = '42'; different.assets[0].symbol = 'ALTERNATE';
  const results = await Promise.allSettled([runtime.initialize(scope, assetInitialization()), runtime.initialize(scope, different)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.code, 'COMMAND_CONFLICT');
  assert.deepEqual(await runtime.inspect(scope), results.find(x => x.status === 'fulfilled').value.state);
  assert.equal((await store.read(scope)).length, 1);
});

test('invalid initial balance sets are refused before any database write', async () => {
  const scope = scopeFor('invalid'); const input = assetInitialization(); input.balances.pop();
  await assert.rejects(runtime.initialize(scope, input), { code: 'INVALID_INPUT' });
  assert.deepEqual(await store.read(scope), []);
  const first = await runtime.initialize(scope, assetInitialization());
  await assert.rejects(runtime.initialize(scope, input), { code: 'INVALID_INPUT' });
  assert.deepEqual(await runtime.inspect(scope), first.state);
});

test('asset and marker runtimes cannot initialize over each other or rewrite old scenarios', async () => {
  const markerScope = scopeFor('old-marker'); const asset = scopeFor('new-asset');
  const marker = new PersistentMarkerRuntime(store);
  await marker.initialize(markerScope, 1000); const markerBefore = await store.read(markerScope);
  await assert.rejects(runtime.initialize(markerScope, assetInitialization()), { code: 'CHECKPOINT_INVALID' });
  await assert.rejects(runtime.inspect(markerScope), { code: 'CHECKPOINT_INVALID' });
  const saved = await runtime.initialize(asset, assetInitialization());
  await assert.rejects(marker.initialize(asset, 1000));
  assert.deepEqual(await store.read(markerScope), markerBefore);
  assert.deepEqual(await runtime.inspect(asset), saved.state);
});

test('account and asset names cannot mix balances across scenario, environment or revision', async () => {
  const scopes = [scopeFor('isolate'), scopeFor('isolate', { scenarioRevision: 1 }), scopeFor('isolate', { environmentId: 'separate-assets' }), scopeFor('different')];
  for (const [i, scope] of scopes.entries()) {
    const initial = assetInitialization(); initial.balances[1].amountAtoms = String(i);
    await runtime.initialize(scope, initial);
  }
  for (const [i, scope] of scopes.entries()) assert.equal((await runtime.balance(scope, query(scope))).amountAtoms, String(i));
  for (const other of scopes.slice(1)) await assert.rejects(runtime.balance(scopes[0], query(other)), { code: 'CONTEXT_MISMATCH' });
});

test('initialization and balance query inputs are captured before asynchronous database access', async () => {
  const scope = scopeFor('input-capture'); const input = assetInitialization();
  const pending = runtime.initialize(scope, input); input.balances[1].amountAtoms = '999'; input.assets[0].decimals = 18;
  await pending;
  const request = structuredClone(query(scope)); const read = runtime.balance(scope, request);
  request.account.accountId = 'nobody'; request.asset.decimals = 18;
  assert.equal((await read).amountAtoms, '0');
  assert.equal((await runtime.balance(scope, query(scope))).amountAtoms, '0');
});

test('asset database write failure leaves no initialization and a retry credits only once', async () => {
  const scope = scopeFor('sql-failure');
  await owner.query(`CREATE FUNCTION play402_local_v1.batch08_reject_asset() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.scope_key = TG_ARGV[0] THEN RAISE EXCEPTION 'private-asset-sql-input'; END IF; RETURN NEW; END $$`);
  // The trigger targets only this suite-created scenario, not other users or old marker fixtures.
  const literal = "'" + scenarioKey(scope).replaceAll("'", "''") + "'";
  await owner.query(`CREATE TRIGGER batch08_reject_asset BEFORE INSERT ON play402_local_v1.snapshots FOR EACH ROW EXECUTE FUNCTION play402_local_v1.batch08_reject_asset(${literal})`);
  try {
    await assert.rejects(runtime.initialize(scope, assetInitialization()), e => e.code === 'STORAGE_FAILURE' && !JSON.stringify(e).includes('private-asset-sql-input'));
    assert.deepEqual(await store.read(scope), []);
  } finally {
    await owner.query('DROP TRIGGER batch08_reject_asset ON play402_local_v1.snapshots');
    await owner.query('DROP FUNCTION play402_local_v1.batch08_reject_asset()');
  }
  assert.equal((await runtime.initialize(scope, assetInitialization())).created, true);
  assert.equal((await runtime.initialize(scope, assetInitialization())).created, false);
});

test('corrupted asset evidence with a recalculated outer checksum is refused, not reset', async () => {
  const scope = scopeFor('corrupt'); const before = await runtime.initialize(scope, assetInitialization());
  const original = (await store.read(scope))[0]; const corrupt = structuredClone(original);
  corrupt.value.initialization.balances.pop();
  corrupt.digest = captureJson({ schemaVersion: 1, key: corrupt.key, revision: 0, valueDigest: captureJson(corrupt.value).digest }).digest;
  await owner.query('UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1', [scenarioKey(scope), JSON.stringify(corrupt)]);
  try {
    await assert.rejects(runtime.inspect(scope), { code: 'INVALID_INPUT' });
    await assert.rejects(runtime.initialize(scope, assetInitialization()), { code: 'INVALID_INPUT' });
    assert.deepEqual((await store.read(scope))[0], corrupt);
  } finally {
    await owner.query('UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1', [scenarioKey(scope), JSON.stringify(original)]);
  }
  assert.deepEqual(await runtime.inspect(scope), before.state);
});

test('lost acknowledgement after a real asset COMMIT does not cause repeated funding', async () => {
  const scope = scopeFor('unknown'); const faultPool = createLocalPool(await readLocalConfig()); let injected = false;
  faultPool.on('connect', client => {
    const original = client.query;
    client.query = (...args) => {
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      const result = Reflect.apply(original, client, args);
      if (!injected && sql?.trim().toLowerCase() === 'commit') {
        injected = true;
        return Promise.resolve(result).then(() => { throw new Error('private-asset-ack'); });
      }
      return result;
    };
  });
  try {
    const fault = new PersistentAssetRuntime(new PgScenarioStore(faultPool));
    await assert.rejects(fault.initialize(scope, assetInitialization()), e => e.code === 'WRITE_OUTCOME_UNKNOWN' && !JSON.stringify(e).includes('private-asset-ack'));
    assert.equal(injected, true);
    const state = await runtime.inspect(scope);
    assert.deepEqual(await runtime.initialize(scope, assetInitialization()), { created: false, state });
    assert.equal((await store.read(scope)).length, 1);
  } finally { await faultPool.end(); }
});

test('an unavailable asset database is an explicit storage failure, not an empty or funded scenario', async () => {
  const closed = createLocalPool(await readLocalConfig()); await closed.end();
  const unavailable = new PersistentAssetRuntime(new PgScenarioStore(closed)); const scope = scopeFor('unavailable');
  await assert.rejects(unavailable.inspect(scope), { code: 'STORAGE_FAILURE' });
  await assert.rejects(unavailable.initialize(scope, assetInitialization()), { code: 'STORAGE_FAILURE' });
  assert.deepEqual(await store.read(scope), []);
});

const execute = promisify(execFile);
function cli(args, input = '') {
  const pending = execute(process.execPath, ['--import', 'tsx', 'scripts/local-assets.ts', ...args], { cwd: projectDirectory, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  pending.child.stdin.on('error', () => {}); pending.child.stdin.end(input);
  return pending;
}
test('separate asset CLI processes initialize only from explicit input and return the same persisted state', async () => {
  const id = `b8-cli-${runId}`;
  const saved = JSON.parse((await cli(['initialize', id], JSON.stringify(assetInitialization()))).stdout);
  assert.equal(saved.created, true);
  assert.deepEqual(JSON.parse((await cli(['inspect', id])).stdout), saved.state);
  assert.deepEqual(JSON.parse((await cli(['initialize', id], JSON.stringify(assetInitialization()))).stdout), { created: false, state: saved.state });
  const zero = JSON.parse((await cli(['balance', id, 'bob', 'six'])).stdout);
  assert.equal(zero.balance.amountAtoms, '0');
  assert.equal(zero.executionKind, 'initial-balances-only');
  await assert.rejects(cli(['balance', id, 'nobody', 'six']), e => e.code === 1 && e.stdout === '');
});

test('asset CLI malformed, missing, oversized and conflicting input fails safely without automatic initialization', async () => {
  const id = `b8-cli-bad-${runId}`;
  for (const input of ['', '{"private-invalid', ' '.repeat(65537), JSON.stringify({ ...assetInitialization(), accounts: [] })]) {
    await assert.rejects(cli(['initialize', id], input), e => e.code === 1 && e.stdout === '' && !e.stderr.includes('private-invalid'));
  }
  await assert.rejects(cli(['inspect', id]), e => e.code === 1);
  const saved = JSON.parse((await cli(['initialize', id], JSON.stringify(assetInitialization()))).stdout).state;
  const changed = assetInitialization(); changed.balances[0].amountAtoms = '2';
  await assert.rejects(cli(['initialize', id], JSON.stringify(changed)), e => e.code === 1);
  assert.deepEqual(JSON.parse((await cli(['inspect', id])).stdout), saved);
});

test('review: unknown records in an asset scenario are not ignored or erased during recovery', async () => {
  const scope = scopeFor('unknown-record'); await runtime.initialize(scope, assetInitialization());
  await store.mutate(scope, session => session.compareAndSwap({ scope, namespace: 'unexpected', recordId: 'evidence' }, null, { retained: true }));
  const before = await store.read(scope);
  await assert.rejects(runtime.inspect(scope), { code: 'CHECKPOINT_INVALID' });
  await assert.rejects(runtime.initialize(scope, assetInitialization()), { code: 'CHECKPOINT_INVALID' });
  assert.deepEqual(await store.read(scope), before);
});
