import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';
import { parseScenarioScope } from '../src/modules/foundation/context';
import { captureJson } from '../src/adapters/mock/values';
import { boardInitialization } from '../tests/local-leaderboard-fixtures.mjs';

const scopeFor = (scenarioId: string) => parseScenarioScope({ mode: 'local-mock', schemaVersion: 1,
  environmentId: 'local-participation', scenarioId, scenarioRevision: 0 });
async function main() {
  const [command] = process.argv.slice(2);
  if (process.argv.length !== 3 || !['initialize', 'sync', 'inspect', 'retained'].includes(command)) throw Error('Explicit rehearsal action required.');
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  const writer = new PersistentParticipationRuntime(store), reader = new PersistentParticipationReadRuntime(store);
  const scope = scopeFor('batch15-v8');
  async function snapshot(target: ReturnType<typeof scopeFor>) {
    const rows = await store.read(target), source = await writer.inspect(target), projection = await reader.inspect(target);
    return { scenarioId: target.scenarioId, digest: captureJson(rows).digest,
      sourceDigest: captureJson(rows.filter(row => row.key.namespace !== 'participation-read-model')).digest,
      revision: source.revision, clockRevision: source.clock.context.clockRevision, nowMs: source.clock.nowMs,
      totalTickets: source.round.totalTickets, statuses: source.transactions.map(tx => tx.status),
      entries: source.entries.map(entry => ({ accountId: entry.accountId, ticketCount: entry.ticketCount })),
      board: projection ? await reader.leaderboard(target) : null };
  }
  try {
    if (command === 'retained') {
      const result = [];
      for (const id of ['batch10-recovery', 'batch13-purchase', 'batch14-leaderboard']) result.push(await snapshot(scopeFor(id)));
      process.stdout.write(JSON.stringify(result) + '\n'); return;
    }
    if (command === 'initialize') {
      if ((await store.read(scope)).length) throw Error('Existing scenario must not be overwritten.');
      await writer.initialize(scope, boardInitialization());
    } else if (command === 'sync') await reader.sync(scope);
    process.stdout.write(JSON.stringify(await snapshot(scope)) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => { process.stderr.write('V8 rehearsal failed. Inspect only the fixed batch15-v8 scenario; no automatic reset or retry.\n'); process.exitCode = 1; });
