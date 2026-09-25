import assert from 'node:assert/strict';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';
import { parseScenarioScope } from '../src/modules/foundation/context';
import { identifier } from '../src/modules/foundation/validation';
import { hashText } from '../src/adapters/mock/values';
import { ParticipationResponseGate } from '../src/adapters/client/participation-response-gate';
import { parseParticipationRoundResult, parseParticipationPage, parseParticipationTransactionResult, type ParticipationPage } from '../src/adapters/client/participation-view-contract';

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
/** Read-only compatibility rehearsal against an explicit existing local participation scenario. */
async function main() {
  if (process.argv.length !== 3) throw new Error('One explicit existing scenario is required.');
  const scenarioId = identifier(process.argv[2], 'scenarioId');
  const scope = parseScenarioScope({ mode: 'local-mock', environmentId: 'local-participation', schemaVersion: 1, scenarioId, scenarioRevision: 0 });
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  const reader = new PersistentParticipationReadRuntime(store);
  try {
    const before = await store.read(scope);
    const source = await new PersistentParticipationRuntime(store).inspect(scope), projection = await reader.inspect(scope);
    assert.ok(projection); assert.equal(before.length, 4);
    const round = parseParticipationRoundResult(wire(await reader.round(scope)));
    const bound = { round: round.round.ref, asset: round.round.asset };
    let pagesChecked = 0, transactionsChecked = 0;
    const accountEntries: Record<string, number> = Object.create(null);
    for (const viewer of projection.data.accounts) {
      for (const sort of ['source-asc', 'source-desc'] as const) {
        const query = reader.entries(scope, { maxSnapshots: 1, maxPageSize: 1 }), gate = new ParticipationResponseGate();
        let request = { requestId: 'compatibility-read', scope, viewer, sort, pageSize: 1, cursor: null as string | null };
        let previous: ParticipationPage | undefined, first: ParticipationPage | undefined;
        const items: ParticipationPage['items'][number][] = [];
        do {
          const ticket = gate.begin({ kind: 'entries', ...request, ...bound }, previous);
          const raw = wire(await query.read(scope, request)), accepted = gate.receive(ticket, raw);
          assert.equal(accepted.kind, 'accepted'); assert.equal(gate.receive(ticket, raw).kind, 'ignored');
          const page = parseParticipationPage(raw, bound); pagesChecked++; first ??= page; items.push(...page.items);
          request = { ...request, cursor: page.page.nextCursor }; previous = page;
        } while (request.cursor !== null);
        const expected: ParticipationPage['items'][number][] = projection.data.entries.filter(row => row.accountId === viewer.accountId);
        if (sort === 'source-desc') expected.reverse();
        assert.deepEqual(items, expected); accountEntries[viewer.accountId] = items.length;
        query.release(scope, { ...request, cursor: first.page.cursor }); gate.dispose();
      }
    }
    for (const tx of source.transactions) {
      const raw = wire(await reader.transaction(scope, { viewer: tx.actor, transaction: tx.ref }));
      const parsed = parseParticipationTransactionResult(raw), gate = new ParticipationResponseGate();
      assert.deepEqual(parsed.transaction, tx);
      const ticket = gate.begin({ kind: 'transaction', requestId: 'compatibility-read', scope, viewer: tx.actor, transaction: tx.ref, ...bound });
      assert.equal(gate.receive(ticket, raw).kind, 'accepted'); transactionsChecked++;
    }
    const gate = new ParticipationResponseGate(), viewer = projection.data.accounts[0];
    const request = { kind: 'round', requestId: 'compatibility-read', scope, viewer };
    const old = gate.begin(request), current = gate.begin(request);
    assert.equal(gate.receive(old, wire(round)).kind, 'ignored');
    assert.equal(gate.receive(current, wire(round)).kind, 'accepted');
    const after = await store.read(scope); assert.deepEqual(after, before);
    process.stdout.write(JSON.stringify({ mode: 'local-mock', executionKind: 'simulated-participation', scenarioId,
      snapshotCount: before.length, sourceRevision: source.revision, clockRevision: source.clock.context.clockRevision,
      projectionRevision: projection.revision, roundStatus: round.round.status, freshness: round.freshness.state,
      totalTickets: round.round.totalTickets, participationAmountAtoms: round.round.participationAmountAtoms,
      pagesChecked, transactionsChecked, accountEntries, oldAttemptIgnored: true, acceptedOnce: true,
      snapshotsUnchanged: true, memoryCursorsReleased: true,
      sourceDigest: hashText(JSON.stringify(source)), projectionDigest: hashText(JSON.stringify(projection)),
      snapshotsDigest: hashText(JSON.stringify(before)) }) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => {
  process.stderr.write('Client compatibility check failed. No initialization, reset, repair, synchronization or purchase was performed.\n');
  process.exitCode = 1;
});
