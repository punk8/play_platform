import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import test, { before, after } from 'node:test';
import { createLocalPool, readLocalConfig, projectDirectory } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentMarkerRuntime } from '../../src/server/local-pg/marker-runtime.ts';
import { migrateLocalDatabase } from '../../src/server/local-pg/migrate.ts';
import { parseScenarioScope, scenarioKey } from '../../src/modules/foundation/context.ts';
import { virtualAccount } from '../../src/modules/foundation/references.ts';
import { createHarness, registerMarker, confirmMarker, rawBlock } from '../rehearsal/harness.ts';

const execute = promisify(execFile);
const runId = randomUUID().slice(0, 8);
const scopeFor = (id) => parseScenarioScope({ mode: 'local-mock', schemaVersion: 1,
  environmentId: 'postgres-tests', scenarioId: `${runId}-${id}`, scenarioRevision: 0 });
let pool, owner, store, runtime;
before(async () => {
  // Explicit integration suite: missing database fails; it never skips or substitutes an in-memory database.
  pool = createLocalPool(await readLocalConfig());
  owner = createLocalPool(await readLocalConfig('owner'), 'owner');
  await pool.query('select 1 from play402_local_v1.migrations where version = 1');
  store = new PgScenarioStore(pool);
  runtime = new PersistentMarkerRuntime(store);
});
after(async () => { await pool?.end(); await owner?.end(); });

const intent = (scope, id = 'one', marker = 'marker-one') => ({ context: { ...scope, clockRevision: 0 },
  actor: virtualAccount(scope, 'alice'), requestId: id, actionType: 'test.record-marker',
  ruleVersion: 'technical-v1', parameters: { marker }, createdAtMs: 1000 });
async function confirmed(scope, id = 'one', blockHash = 'block-one') {
  const tx = (await runtime.register(scope, intent(scope, id, `marker-${id}`))).transaction;
  const submitted = { eventId: `${id}-submitted`, transaction: tx.ref, type: 'submitted', expectedVersion: 0, observedAtMs: 1000 };
  const confirmation = { eventId: `${id}-confirmed`, transaction: tx.ref, type: 'confirmed', expectedVersion: 1, observedAtMs: 1000,
    receipt: { receiptId: `${id}-receipt`, transaction: tx.ref, executionKind: 'no-funds-test', outcome: 'confirmed', blockNumber: '1', blockHash } };
  await runtime.observe(scope, submitted);
  await runtime.observe(scope, confirmation);
  const block = { scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', completeness: 'sealed', blockNumber: '1', blockHash, parentHash: 'mock-root',
    events: [{ scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', blockNumber: '1', blockHash, parentHash: 'mock-root', transaction: tx.ref,
      transactionIndex: 0, logIndex: 0, eventType: 'test.marker-recorded', payloadVersion: 1, ruleVersion: 'technical-v1', payload: { marker: `marker-${id}` } }] };
  return { tx, submitted, confirmation, block };
}

test('PostgreSQL initializes clock and projection atomically; repeated initialization does not reset data', async () => {
  const scope = scopeFor('initialize');
  const result = await Promise.all([runtime.initialize(scope, 1000), runtime.initialize(scope, 1000)]);
  assert.deepEqual(result[0], result[1]);
  assert.equal((await store.read(scope)).length, 2);
  await assert.rejects(runtime.initialize(scope, 2000), { code: 'COMMAND_CONFLICT' });
  assert.equal((await runtime.inspect(scope)).clock.nowMs, 1000);
});

test('missing scenarios are explicit failures, not auto-created empty successes', async () => {
  const scope = scopeFor('missing');
  await assert.rejects(runtime.inspect(scope), { code: 'NOT_FOUND' });
  assert.deepEqual(await store.read(scope), []);
});

test('confirmed journal, delayed projection and repeated operations survive new connections', async () => {
  const scope = scopeFor('full-flow');
  await runtime.initialize(scope, 1000);
  const { tx, submitted, confirmation, block } = await confirmed(scope);
  assert.equal((await runtime.inspect(scope)).projection.state.rows.length, 0);
  await runtime.appendBlock(scope, block);
  const command = { requestId: 'sync-one', targetHead: 'block-one', expectedRevision: 0 };
  await runtime.syncProjection(scope, command);
  const before = await runtime.inspect(scope);
  assert.equal((await runtime.register(scope, intent(scope))).created, false);
  await runtime.observe(scope, submitted);
  await runtime.observe(scope, confirmation);
  await runtime.appendBlock(scope, block);
  await runtime.syncProjection(scope, command);
  assert.deepEqual(await runtime.inspect(scope), before);
  const secondPool = createLocalPool(await readLocalConfig());
  try {
    const reopened = await new PersistentMarkerRuntime(new PgScenarioStore(secondPool)).inspect(scope);
    assert.deepEqual(reopened, before);
    assert.deepEqual(reopened.transactions[0].ref, tx.ref);
    assert.equal(reopened.projection.state.rows[0].eventId, reopened.blocks[0].events[0].eventId);
  } finally { await secondPool.end(); }
});

test('two simultaneous registrations produce one intent; changed parameters fail without mutation', async () => {
  const scope = scopeFor('register-race');
  await runtime.initialize(scope, 1000);
  const results = await Promise.all([runtime.register(scope, intent(scope)), runtime.register(scope, intent(scope))]);
  assert.equal(results.filter((result) => result.created).length, 1);
  const before = await store.read(scope);
  await assert.rejects(runtime.register(scope, intent(scope, 'one', 'changed')), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(await store.read(scope), before);
});

test('concurrent old-context clock commands have one winner and preserve history', async () => {
  const scope = scopeFor('clock-race');
  await runtime.initialize(scope, 1000);
  const common = { context: { ...scope, clockRevision: 0 }, actor: virtualAccount(scope, 'alice'), reasonCode: 'test' };
  const results = await Promise.allSettled([
    runtime.advanceClock(scope, { ...common, commandId: 'a', toTimeMs: 2000 }),
    runtime.advanceClock(scope, { ...common, commandId: 'b', toTimeMs: 3000 }),
  ]);
  assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1);
  assert.equal(results.find((row) => row.status === 'rejected').reason.code, 'CONTEXT_MISMATCH');
  const state = await runtime.inspect(scope);
  assert.equal(state.clock.history.length, 1);
  const { fromTimeMs, fromClockRevision, toClockRevision, ...command } = state.clock.history[0];
  void fromTimeMs; void fromClockRevision; void toClockRevision;
  await runtime.advanceClock(scope, command);
  assert.deepEqual((await runtime.inspect(scope)).clock, state.clock);
});

test('database transaction rejects stale CAS even across independent pools', async () => {
  const scope = scopeFor('cas-race');
  const key = { scope, namespace: 'cas', recordId: 'one' };
  await store.mutate(scope, (session) => session.compareAndSwap(key, null, { count: 0 }));
  const otherPool = createLocalPool(await readLocalConfig());
  try {
    const other = new PgScenarioStore(otherPool);
    const results = await Promise.allSettled([store.mutate(scope, (s) => s.compareAndSwap(key, 0, { count: 1 })),
      other.mutate(scope, (s) => s.compareAndSwap(key, 0, { count: 2 }))]);
    assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1);
    assert.equal(results.find((row) => row.status === 'rejected').reason.code, 'STALE_SNAPSHOT');
    assert.equal((await store.read(scope))[0].revision, 1);
  } finally { await otherPool.end(); }
});

test('a thrown callback and cross-scope writes both leave PostgreSQL unchanged', async () => {
  const scope = scopeFor('rollback');
  const key = { scope, namespace: 'test', recordId: 'one' };
  await assert.rejects(store.mutate(scope, (session) => {
    session.compareAndSwap(key, null, { marker: 'one' });
    throw new Error('private-input');
  }), (error) => error.code === 'STORAGE_FAILURE' && !error.message.includes('private-input'));
  await assert.rejects(store.mutate(scope, (session) => session.compareAndSwap({ ...key, scope: scopeFor('foreign') }, null, {})), { code: 'CONTEXT_MISMATCH' });
  assert.deepEqual(await store.read(scope), []);
});

test('a real SQL failure on the second write rolls back the first write and hides SQL details', async () => {
  const scope = scopeFor('sql-failure');
  await owner.query(`CREATE FUNCTION play402_local_v1.batch07_reject_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.record_id = 'test-reject-write' THEN RAISE EXCEPTION 'private-sql-test-input'; END IF; RETURN NEW; END $$`);
  await owner.query('CREATE TRIGGER batch07_reject_write BEFORE INSERT ON play402_local_v1.snapshots FOR EACH ROW EXECUTE FUNCTION play402_local_v1.batch07_reject_write()');
  try {
    await assert.rejects(store.mutate(scope, (session) => {
      session.compareAndSwap({ scope, namespace: 'test', recordId: 'first' }, null, { value: 1 });
      session.compareAndSwap({ scope, namespace: 'test', recordId: 'test-reject-write' }, null, { value: 2 });
    }), (error) => error.code === 'STORAGE_FAILURE' && !JSON.stringify(error).includes('private-sql-test-input'));
    assert.deepEqual(await store.read(scope), []);
  } finally {
    await owner.query('DROP TRIGGER batch07_reject_write ON play402_local_v1.snapshots');
    await owner.query('DROP FUNCTION play402_local_v1.batch07_reject_write()');
  }
});

test('format-valid foreign source and future observations cannot be persisted', async () => {
  const scope = scopeFor('bad-source');
  await runtime.initialize(scope, 1000);
  const fixture = createHarness('foreign-fixture');
  const block = confirmMarker(fixture, registerMarker(fixture, 'one', 'marker-one'), 'block-one', 'mock-root', '1');
  const before = await store.read(scope);
  await assert.rejects(runtime.appendBlock(scope, rawBlock(block)), { code: 'CONTEXT_MISMATCH' });
  const tx = (await runtime.register(scope, intent(scope))).transaction;
  await assert.rejects(runtime.observe(scope, { eventId: 'future', transaction: tx.ref, type: 'submitted', expectedVersion: 0, observedAtMs: 9999 }), { code: 'INVALID_INPUT' });
  assert.equal((await runtime.inspect(scope)).transactions[0].status, 'awaiting-confirmation');
  assert.equal((await store.read(scope)).length, before.length + 1);
});

test('branch switch retains detached source and retracted receipt history after reopening', async () => {
  const scope = scopeFor('branches');
  await runtime.initialize(scope, 1000);
  const a = await confirmed(scope, 'a', 'block-a');
  await runtime.appendBlock(scope, a.block);
  await runtime.syncProjection(scope, { requestId: 'sync-a', targetHead: 'block-a', expectedRevision: 0 });
  const b = await confirmed(scope, 'b', 'block-b');
  await runtime.appendBlock(scope, b.block);
  await runtime.syncProjection(scope, { requestId: 'sync-b', targetHead: 'block-b', expectedRevision: 1 });
  await runtime.observe(scope, { eventId: 'retract-a', transaction: a.tx.ref, type: 'retracted', expectedVersion: 2, observedAtMs: 1000, receiptId: 'a-receipt' });
  const state = await runtime.inspect(scope);
  assert.equal(state.blocks.length, 2);
  assert.deepEqual(state.projection.state.rows.map((r) => r.marker), ['marker-b']);
  const old = state.transactions.find((tx) => tx.ref.id === a.tx.ref.id);
  assert.equal(old.status, 'retracted');
  assert.equal(old.history[1].receipt.blockHash, 'block-a');
});

test('corrupt database snapshots are refused rather than silently reset', async () => {
  const scope = scopeFor('corruption');
  await runtime.initialize(scope, 1000);
  const before = await store.read(scope);
  await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=jsonb_set(snapshot,'{digest}','\"invalid\"') WHERE scope_key=$1 AND namespace='clock'", [scenarioKey(scope)]);
  try { await assert.rejects(runtime.inspect(scope), { code: 'CHECKPOINT_INVALID' }); }
  finally {
    const clock = before.find((row) => row.key.namespace === 'clock');
    await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1 AND namespace='clock'", [scenarioKey(scope), JSON.stringify(clock)]);
  }
  assert.deepEqual(await store.read(scope), before);
});

test('application role cannot delete, truncate, create schema, create roles or bypass row security', async () => {
  const result = await pool.query(`SELECT
    has_table_privilege(current_user,'play402_local_v1.snapshots','SELECT,INSERT,UPDATE') AS can_use,
    has_table_privilege(current_user,'play402_local_v1.snapshots','DELETE') AS can_delete,
    has_table_privilege(current_user,'play402_local_v1.snapshots','TRUNCATE') AS can_truncate,
    has_schema_privilege(current_user,'play402_local_v1','CREATE') AS can_create,
    rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname=current_user`);
  assert.deepEqual(result.rows[0], { can_use: true, can_delete: false, can_truncate: false, can_create: false,
    rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
});

test('repeated migration is a verified no-op and preserves recorded data', async () => {
  const scope = scopeFor('migration');
  await runtime.initialize(scope, 1000);
  const before = await store.read(scope);
  assert.deepEqual(await migrateLocalDatabase(owner), { version: 1, applied: false });
  assert.deepEqual(await store.read(scope), before);
});

test('separate CLI processes see the same state, including after replaying the original seed', async () => {
  const id = `process-${runId}`;
  const cli = async (command) => JSON.parse((await execute(process.execPath,
    ['--import', 'tsx', 'scripts/local-marker.ts', command, id], { cwd: projectDirectory, timeout: 15000 })).stdout);
  const saved = await cli('seed');
  assert.equal(saved.transactions, 1);
  assert.deepEqual(saved.markers, ['marker-one']);
  assert.deepEqual(await cli('inspect'), saved);
  assert.deepEqual(await cli('seed'), saved);
  const advanced = await cli('advance');
  assert.equal(advanced.nowMs, 2000);
  assert.deepEqual(await cli('seed'), advanced);
  assert.deepEqual(await cli('advance'), advanced);
});

test('killing a writer after SQL writes but before COMMIT leaves no partial record or retained lock', { timeout: 20000 }, async () => {
  const scope = scopeFor('process-kill');
  const child = fork(`${projectDirectory}/tests/postgres/interrupt-worker.ts`, [JSON.stringify(scope)],
    { cwd: projectDirectory, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(message.stage, 'before-commit');
    assert.deepEqual(await store.read(scope), []);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    assert.deepEqual(await store.read(scope), []);
    await store.mutate(scope, (session) => session.compareAndSwap({ scope, namespace: 'interrupt-test', recordId: 'one' }, null, { committed: true }));
    assert.equal((await store.read(scope))[0].value.committed, true);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('transaction workspace closes before asynchronous database flush', async () => {
  const scope = scopeFor('session-lifetime');
  let lateResult;
  await store.mutate(scope, (session) => {
    session.compareAndSwap({ scope, namespace: 'lifetime', recordId: 'one' }, null, { saved: true });
    queueMicrotask(() => {
      try {
        session.compareAndSwap({ scope, namespace: 'lifetime', recordId: 'late' }, null, { saved: false });
        lateResult = 'unexpected-write';
      } catch (error) { lateResult = error.code; }
    });
  });
  assert.equal(lateResult, 'SESSION_CLOSED');
  assert.equal((await store.read(scope)).length, 1);
});

test('lost acknowledgement after real COMMIT is reported as unknown and re-read prevents duplicate initialization', async () => {
  const scope = scopeFor('commit-reply-lost');
  const faultPool = createLocalPool(await readLocalConfig());
  let injected = false;
  faultPool.on('connect', (client) => {
    const original = client.query;
    client.query = (...args) => {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      const result = Reflect.apply(original, client, args);
      if (!injected && text?.trim().toLowerCase() === 'commit') {
        injected = true;
        return Promise.resolve(result).then(() => { throw new Error('private-commit-reply'); });
      }
      return result;
    };
  });
  try {
    const faultRuntime = new PersistentMarkerRuntime(new PgScenarioStore(faultPool));
    await assert.rejects(faultRuntime.initialize(scope, 1000), (error) =>
      error.code === 'WRITE_OUTCOME_UNKNOWN' && !JSON.stringify(error).includes('private-commit-reply'));
    assert.equal(injected, true);
    assert.equal((await store.read(scope)).length, 2);
    const saved = await runtime.inspect(scope);
    await runtime.initialize(scope, 1000);
    assert.deepEqual(await runtime.inspect(scope), saved);
  } finally { await faultPool.end(); }
});

test('unknown outcome persists across time advancement without auto-confirming or resubmitting', async () => {
  const scope = scopeFor('unknown');
  await runtime.initialize(scope, 1000);
  const tx = (await runtime.register(scope, intent(scope))).transaction;
  await runtime.observe(scope, { eventId: 'submit', transaction: tx.ref, type: 'submitted', expectedVersion: 0, observedAtMs: 1000 });
  await runtime.observe(scope, { eventId: 'unknown', transaction: tx.ref, type: 'unknown', expectedVersion: 1, observedAtMs: 1000, reasonCode: 'test-timeout' });
  await runtime.advanceClock(scope, { commandId: 'wait', context: { ...scope, clockRevision: 0 }, actor: virtualAccount(scope, 'alice'), toTimeMs: 1000000, reasonCode: 'test-wait' });
  const waiting = await runtime.inspect(scope);
  assert.equal(waiting.transactions.length, 1);
  assert.equal(waiting.transactions[0].status, 'unknown');
  assert.equal(waiting.projection.state.rows.length, 0);
  await runtime.observe(scope, { eventId: 'confirmed', transaction: tx.ref, type: 'confirmed', expectedVersion: 2, observedAtMs: 1000000,
    receipt: { receiptId: 'late-receipt', transaction: tx.ref, executionKind: 'no-funds-test', outcome: 'confirmed', blockNumber: '1', blockHash: 'late-block' } });
  const saved = await runtime.inspect(scope);
  assert.equal(saved.transactions.length, 1);
  assert.deepEqual(saved.transactions[0].history.map((row) => row.type), ['submitted', 'unknown', 'confirmed']);
});
