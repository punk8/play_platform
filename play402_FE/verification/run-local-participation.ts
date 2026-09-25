import assert from 'node:assert/strict';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { virtualAccount } from '../src/modules/foundation/references';
import { identifier } from '../src/modules/foundation/validation';
import { hashText } from '../src/adapters/mock/values';
import { participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from '../tests/participation-fixtures.mjs';

/** Explicit technical rehearsal only; these fixed fixture decisions are not a player approval UI. */
async function main() {
  if (process.argv.length !== 3) throw new Error('Explicit rehearsal scenario required.');
  const scenarioId = identifier(process.argv[2], 'scenarioId');
  const scope = participationScope(scenarioId, { environmentId: 'local-participation' });
  const pool = createLocalPool(await readLocalConfig());
  const runtime = new PersistentParticipationRuntime(new PgScenarioStore(pool));
  try {
    await runtime.initialize(scope, participationInitialization());
    for (const [requestId, tickets, actor, amountAtoms] of [['first', '2', 'alice', '2000000'], ['second', '3', 'bob', '3000000']]) {
      const tx = (await runtime.apply(scope, submitCommand(scope, requestId, tickets, actor))).transaction;
      assert.equal(tx.amountAtoms, amountAtoms);
      await runtime.apply(scope, { ...approveCommand(scope, tx, `approve-${requestId}`), amountAtoms });
      assert.equal((await runtime.apply(scope, executeCommand(scope, tx, `execute-${requestId}`))).transaction.status, 'confirmed');
    }
    const rejected = (await runtime.apply(scope, submitCommand(scope, 'rejected', '1'))).transaction;
    await runtime.apply(scope, { type: 'decide', context: { ...scope, clockRevision: 0 }, commandId: 'reject', actor: rejected.actor, transaction: rejected.ref, decision: 'reject' });
    const late = (await runtime.apply(scope, submitCommand(scope, 'late', '1'))).transaction;
    await runtime.apply(scope, { ...approveCommand(scope, late, 'approve-late'), amountAtoms: '1000000' });
    await runtime.advanceClock(scope, { commandId: 'close-round', context: { ...scope, clockRevision: 0 }, actor: virtualAccount(scope, 'alice'), toTimeMs: 2000, reasonCode: 'test-cutoff' });
    assert.equal((await runtime.apply(scope, executeCommand(scope, late, 'execute-late', 1))).transaction.receipt?.outcome, 'failed');
    const state = await runtime.inspect(scope);
    assert.deepEqual(state.transactions.map(tx => tx.status), ['confirmed', 'confirmed', 'rejected', 'failed']);
    assert.equal(state.vault.amountAtoms, '5000000');
    assert.equal(state.round.totalTickets, '5');
    assert.deepEqual(state.entries.map(entry => [entry.accountId, entry.firstTicket, entry.lastTicket]), [['alice', '1', '2'], ['bob', '3', '5']]);
    assert.equal(state.events.length, 2);
    assert.equal(state.reconciliation.every(row => row.balanced), true);
    const original = state.transactions[0];
    assert.equal((await runtime.apply(scope, executeCommand(scope, original, 'execute-first'))).applied, false);
    assert.deepEqual(await runtime.inspect(scope), state);
    process.stdout.write(JSON.stringify({ mode: state.mode, executionKind: state.executionKind, scenarioId,
      nowMs: state.clock.nowMs, clockRevision: state.clock.context.clockRevision, journalRevision: state.revision,
      statuses: state.transactions.map(tx => tx.status), roundStatus: state.round.status, totalTickets: state.round.totalTickets,
      vaultAmountAtoms: state.vault.amountAtoms, entries: state.entries,
      balances: state.balances.map(row => ({ accountId: row.account.accountId, assetId: row.asset.assetId, amountAtoms: row.amountAtoms })),
      eventCount: state.events.length, reconciled: true, stateDigest: hashText(JSON.stringify(state)) }) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => {
  process.stderr.write('Local participation rehearsal failed; inspect the original scenario. No automatic reset or alternative payment was performed.\n');
  process.exitCode = 1;
});
