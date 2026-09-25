import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime.ts';
import { boardInitialization } from '../local-leaderboard-fixtures.mjs';
import { participationScope, submitCommand, approveCommand, executeCommand } from '../participation-fixtures.mjs';
const runId = randomUUID().slice(0, 8), scopeFor = id => participationScope(`b14-${runId}-${id}`);
let pool, store, writer, reader;
before(async () => { pool = createLocalPool(await readLocalConfig()); store = new PgScenarioStore(pool); writer = new PersistentParticipationRuntime(store); reader = new PersistentParticipationReadRuntime(store); });
after(async () => { await pool?.end(); });
async function init(id) { const scope = scopeFor(id); await writer.initialize(scope, boardInitialization()); return scope; }
async function buy(scope, id, count, actor = 'alice') {
 const tx = (await writer.apply(scope, submitCommand(scope, id, count, actor))).transaction;
 await writer.apply(scope, approveCommand(scope, tx, `approve-${id}`)); await writer.apply(scope, executeCommand(scope, tx, `execute-${id}`));
}
test('PG board reads never initialize missing scenarios or missing projections', async () => {
 const absent = scopeFor('absent'); await assert.rejects(reader.leaderboard(absent), { code: 'NOT_FOUND' }); assert.deepEqual(await store.read(absent), []);
 const scope = await init('unprojected'), before = await store.read(scope);
 await assert.rejects(reader.leaderboard(scope), { code: 'SOURCE_NOT_READY' }); assert.deepEqual(await store.read(scope), before);
 await reader.sync(scope); const projected = await store.read(scope); assert.deepEqual((await reader.leaderboard(scope)).items, []); assert.deepEqual(await store.read(scope), projected);
});
test('PG board aggregates exact saved tickets and ties without altering any source or projection rows', async () => {
 const scope = await init('ties'); await buy(scope, 'b', '3', 'bob'); await buy(scope, 'a1', '1'); await buy(scope, 'c', '1', 'carol'); await buy(scope, 'a2', '2'); await reader.sync(scope);
 const before = await store.read(scope), result = await reader.leaderboard(scope);
 assert.deepEqual(result.items.map(x => [x.rank, x.accountId, x.ticketCount]), [[1, 'alice', '3'], [1, 'bob', '3'], [3, 'carol', '1']]);
 assert.equal(result.round.round.totalTickets, '7'); assert.deepEqual(await store.read(scope), before);
});
test('PG latest confirmed purchase does not enter saved rankings before explicit synchronization', async () => {
 const scope = await init('lag'); await buy(scope, 'a', '2'); await reader.sync(scope); await buy(scope, 'b', '3', 'bob');
 const before = await store.read(scope), lag = await reader.leaderboard(scope); assert.equal(lag.round.freshness.state, 'behind'); assert.deepEqual(lag.items.map(x => x.accountId), ['alice']);
 assert.deepEqual(await store.read(scope), before); const sources = before.filter(x => x.key.namespace !== 'participation-read-model');
 await reader.sync(scope); assert.deepEqual((await reader.leaderboard(scope)).items.map(x => x.accountId), ['bob', 'alice']);
 assert.deepEqual((await store.read(scope)).filter(x => x.key.namespace !== 'participation-read-model'), sources);
});
test('PG pending, approved and rejected purchases have no ranking tickets', async () => {
 const scope = await init('non-confirmed'); await writer.apply(scope, submitCommand(scope, 'pending'));
 const approved = (await writer.apply(scope, submitCommand(scope, 'approved'))).transaction; await writer.apply(scope, approveCommand(scope, approved));
 const rejected = (await writer.apply(scope, submitCommand(scope, 'rejected'))).transaction;
 const command = { ...approveCommand(scope, rejected, 'reject'), decision: 'reject' }; delete command.amountAtoms;
 await writer.apply(scope, command); await reader.sync(scope); assert.deepEqual((await reader.leaderboard(scope)).items, []);
});
test('PG board survives a new connection and cannot mix another initialized scenario', async () => {
 const scope = await init('reopen'), other = await init('other'); await buy(scope, 'a', '2'); await reader.sync(scope); await reader.sync(other);
 const expected = await reader.leaderboard(scope), pool2 = createLocalPool(await readLocalConfig());
 try { const reopened = new PersistentParticipationReadRuntime(new PgScenarioStore(pool2)); assert.deepEqual(await reopened.leaderboard(scope), expected);
 assert.deepEqual((await reopened.leaderboard(other)).items, []); assert.notDeepEqual((await reopened.leaderboard(other)).round.scope, expected.round.scope);
 } finally { await pool2.end(); }
});
test('offline PG board returns a storage error instead of zero ranks or an empty success', async () => {
 const closed = createLocalPool(await readLocalConfig()); await closed.end();
 await assert.rejects(new PersistentParticipationReadRuntime(new PgScenarioStore(closed)).leaderboard(scopeFor('offline')), { code: 'STORAGE_FAILURE' });
});
