import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';
import { parseScenarioScope } from '../src/modules/foundation/context';
import { captureJson } from '../src/adapters/mock/values';
import { boardInitialization } from '../tests/local-leaderboard-fixtures.mjs';
import { submitCommand, approveCommand, executeCommand } from '../tests/participation-fixtures.mjs';

const scopeFor = (scenarioId: string) => parseScenarioScope({ mode: 'local-mock', schemaVersion: 1,
  environmentId: 'local-participation', scenarioId, scenarioRevision: 0 });
async function main() {
  const [command] = process.argv.slice(2);
  if (process.argv.length !== 3 || !['initialize', 'seed', 'more', 'sync', 'inspect', 'retained'].includes(command)) throw Error('Explicit rehearsal action required.');
  const scope = scopeFor('batch14-leaderboard');
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  const writer = new PersistentParticipationRuntime(store), reader = new PersistentParticipationReadRuntime(store);
  async function snapshot(target: ReturnType<typeof scopeFor>) {
    const rows = await store.read(target), source = await writer.inspect(target), projection = await reader.inspect(target);
    return { scenarioId: target.scenarioId, snapshotDigest: captureJson(rows).digest,
      sourceDigest: captureJson(rows.filter(row => row.key.namespace !== 'participation-read-model')).digest,
      projectionDigest: projection ? captureJson(projection).digest : null,
      revision: source.revision, clockRevision: source.clock.context.clockRevision,
      totalTickets: source.round.totalTickets, statuses: source.transactions.map(tx => tx.status),
      board: projection ? await reader.leaderboard(target) : null };
  }
  async function buy(id: string, count: string, account = 'alice') {
    const tx = (await writer.apply(scope, submitCommand(scope, id, count, account))).transaction;
    await writer.apply(scope, approveCommand(scope, tx, 'approve-' + id));
    const result = await writer.apply(scope, executeCommand(scope, tx, 'execute-' + id));
    if (result.transaction.status !== 'confirmed') throw Error('Unexpected rehearsal outcome.');
  }
  try {
    if (command === 'retained') {
      process.stdout.write(JSON.stringify(await Promise.all(['batch10-recovery', 'batch13-purchase'].map(id => snapshot(scopeFor(id))))) + '\n'); return;
    }
    if (command === 'initialize') {
      if ((await store.read(scope)).length) throw Error('Existing rehearsal must not be overwritten.');
      await writer.initialize(scope, boardInitialization());
    } else if (command === 'seed') {
      if ((await writer.inspect(scope)).revision !== 0) throw Error('Seed requires untouched rehearsal source.');
      await buy('b14-bob', '3', 'bob'); await buy('b14-alice-one', '1'); await buy('b14-carol', '1', 'carol'); await buy('b14-alice-two', '2');
    } else if (command === 'more') {
      if ((await writer.inspect(scope)).revision !== 12) throw Error('More requires the completed initial seed.');
      await buy('b14-bob-more', '1', 'bob');
    } else if (command === 'sync') await reader.sync(scope);
    process.stdout.write(JSON.stringify(await snapshot(scope)) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => { process.stderr.write('Leaderboard rehearsal failed. Inspect the fixed batch14-leaderboard scenario; no automatic reset or retry.\n'); process.exitCode = 1; });
