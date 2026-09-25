import assert from 'node:assert/strict';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';
import { virtualAccount } from '../src/modules/foundation/references';
import { identifier } from '../src/modules/foundation/validation';
import { hashText } from '../src/adapters/mock/values';
import { participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from '../tests/participation-fixtures.mjs';

/** Explicit local technical fixtures only. No actual player confirmation, network API or deployment. */
async function main() {
  const [command, scenarioId] = process.argv.slice(2);
  if (process.argv.length !== 4 || !['prepare', 'inspect'].includes(command)) throw new Error('Explicit command and scenario required.');
  const scope = participationScope(identifier(scenarioId, 'scenarioId'), { environmentId: 'local-participation' });
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  const writer = new PersistentParticipationRuntime(store), reader = new PersistentParticipationReadRuntime(store);
  const sourceRows = async () => (await store.read(scope)).filter(row => row.key.namespace !== 'participation-read-model');
  const sync = async () => { const before = await sourceRows(); await reader.sync(scope); assert.deepEqual(await sourceRows(), before); };
  const request = () => ({ requestId: 'rehearsal', scope, viewer: virtualAccount(scope, 'alice'), sort: 'source-asc', pageSize: 1, cursor: null });
  try {
    if (command === 'prepare' && (await writer.initialize(scope, participationInitialization())).created) {
      await sync();
      for (const [id, count, actor, amountAtoms] of [['first', '2', 'alice', '2000000'], ['second', '3', 'bob', '3000000'], ['third', '1', 'alice', '1000000']]) {
        const tx = (await writer.apply(scope, submitCommand(scope, id, count, actor))).transaction;
        await writer.apply(scope, { ...approveCommand(scope, tx, 'approve-' + id), amountAtoms });
        await writer.apply(scope, executeCommand(scope, tx, 'execute-' + id));
      }
      assert.equal((await reader.round(scope)).freshness.state, 'behind');
      await sync();
      const query = reader.entries(scope, { maxSnapshots: 2, maxPageSize: 2 });
      const firstPage = await query.read(scope, request());
      const extra = (await writer.apply(scope, submitCommand(scope, 'fourth', '1'))).transaction;
      await writer.apply(scope, { ...approveCommand(scope, extra, 'approve-fourth'), amountAtoms: '1000000' });
      await writer.apply(scope, executeCommand(scope, extra, 'execute-fourth'));
      const delayed = await reader.transaction(scope, { viewer: extra.actor, transaction: extra.ref });
      assert.equal(delayed.transaction.status, 'confirmed'); assert.equal(delayed.recordSync.state, 'not-synced');
      await sync();
      const oldNext = await query.read(scope, { ...request(), cursor: firstPage.page.nextCursor });
      assert.equal(oldNext.page.total, 2); assert.equal(oldNext.items[0].firstTicket, '6');
      const fresh = await query.read(scope, request()); assert.equal(fresh.page.total, 3);
      query.release(scope, { ...request(), cursor: firstPage.page.cursor });
      query.release(scope, { ...request(), cursor: fresh.page.cursor });
      await writer.advanceClock(scope, { commandId: 'close-round', context: { ...scope, clockRevision: 0 },
        actor: virtualAccount(scope, 'alice'), toTimeMs: 2000, reasonCode: 'test-cutoff' });
      await sync();
    }
    // Existing scenarios are only verified, never cleared or filled in with alternate fixtures.
    const source = await writer.inspect(scope), projection = await reader.inspect(scope);
    assert.ok(projection); assert.equal(projection.freshness.state, 'current');
    assert.equal(source.round.totalTickets, '7'); assert.equal(source.vault.amountAtoms, '7000000');
    assert.equal(projection.revision, 3); assert.equal(projection.data.round.status, 'closed');
    assert.equal(projection.data.round.participantCount, 2); assert.equal(projection.data.entries.length, 4);
    assert.deepEqual(projection.data.entries.map(entry => [entry.accountId, entry.firstTicket, entry.lastTicket]),
      [['alice', '1', '2'], ['bob', '3', '5'], ['alice', '6', '6'], ['alice', '7', '7']]);
    const originalRows = await sourceRows();
    if (command === 'prepare') assert.equal((await reader.sync(scope)).applied, false);
    assert.deepEqual(await sourceRows(), originalRows);
    process.stdout.write(JSON.stringify({ mode: 'local-mock', executionKind: 'simulated-participation', scenarioId,
      sourceRevision: source.revision, clockRevision: source.clock.context.clockRevision, projectionRevision: projection.revision,
      checkpoint: projection.checkpoint, freshness: projection.freshness.state, roundStatus: projection.data.round.status,
      totalTickets: source.round.totalTickets, vaultAmountAtoms: source.vault.amountAtoms,
      participants: projection.data.round.participantCount, entryCount: projection.data.entries.length,
      aliceEntries: projection.data.entries.filter(entry => entry.accountId === 'alice').length,
      bobEntries: projection.data.entries.filter(entry => entry.accountId === 'bob').length,
      sourceDigest: hashText(JSON.stringify(source)), projectionDigest: hashText(JSON.stringify(projection)) }) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => {
  process.stderr.write('Participation query rehearsal failed. Inspect the original scenario; no automatic reset, repair or alternate purchase was performed.\n');
  process.exitCode = 1;
});
