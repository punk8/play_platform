import { parseScenarioScope } from '../src/modules/foundation/context';
import { virtualAccount } from '../src/modules/foundation/references';
import { readLocalConfig, createLocalPool } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentMarkerRuntime } from '../src/server/local-pg/marker-runtime';

async function main() {
  const [command, scenarioId] = process.argv.slice(2);
  if (process.argv.length !== 4 || !['seed', 'inspect', 'advance'].includes(command)) throw new Error('Invalid local command.');
  const scope = parseScenarioScope({ mode: 'local-mock', schemaVersion: 1, environmentId: 'local-persistent', scenarioId, scenarioRevision: 0 });
  const pool = createLocalPool(await readLocalConfig());
  const runtime = new PersistentMarkerRuntime(new PgScenarioStore(pool));
  try {
    if (command === 'seed') {
      await runtime.initialize(scope, 1000);
      const current = await runtime.inspect(scope);
      const tx = (await runtime.register(scope, { context: current.clock.context, actor: virtualAccount(scope, 'alice'),
        requestId: 'demo-one', actionType: 'test.record-marker', ruleVersion: 'technical-v1',
        parameters: { marker: 'marker-one' }, createdAtMs: current.clock.nowMs })).transaction;
      const observedAtMs = tx.intent.createdAtMs;
      await runtime.observe(scope, { eventId: 'demo-submitted', transaction: tx.ref, type: 'submitted', expectedVersion: 0, observedAtMs });
      await runtime.observe(scope, { eventId: 'demo-confirmed', transaction: tx.ref, type: 'confirmed', expectedVersion: 1, observedAtMs,
        receipt: { receiptId: 'demo-receipt', transaction: tx.ref, executionKind: 'no-funds-test', outcome: 'confirmed', blockNumber: '1', blockHash: 'demo-block' } });
      await runtime.appendBlock(scope, { scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', completeness: 'sealed',
        blockNumber: '1', blockHash: 'demo-block', parentHash: 'mock-root', events: [{
          scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', blockNumber: '1', blockHash: 'demo-block', parentHash: 'mock-root',
          transaction: tx.ref, transactionIndex: 0, logIndex: 0, eventType: 'test.marker-recorded', payloadVersion: 1,
          ruleVersion: 'technical-v1', payload: { marker: 'marker-one' },
        }] });
      await runtime.syncProjection(scope, { requestId: 'demo-sync', targetHead: 'demo-block', expectedRevision: 0 });
    } else if (command === 'advance') {
      await runtime.advanceClock(scope, { commandId: 'demo-time-2000', context: { ...scope, clockRevision: 0 },
        actor: virtualAccount(scope, 'alice'), toTimeMs: 2000, reasonCode: 'test-advance' });
    }
    const state = await runtime.inspect(scope);
    process.stdout.write(JSON.stringify({ mode: state.mode, executionKind: state.executionKind, scenarioId,
      nowMs: state.clock.nowMs, clockRevision: state.clock.context.clockRevision,
      transactions: state.transactions.length, transactionStatuses: state.transactions.map((tx) => tx.status),
      sourceBlocks: state.blocks.length, projectionRevision: state.projection.revision,
      markers: state.projection.state.rows.map((row) => row.marker) }) + '\n');
  } finally { await pool.end(); }
}

main().catch(() => {
  process.stderr.write('Local marker command failed. Inspect the original scenario before retrying; no automatic reset was performed.\n');
  process.exitCode = 1;
});
