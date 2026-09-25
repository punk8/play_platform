import { assetScope } from './asset-fixtures.mjs';
import { StoredAssetGenesis } from '../src/adapters/mock/asset-genesis.ts';
import { StoredVirtualClock } from '../src/adapters/mock/virtual-clock.ts';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { StoredParticipation } from '../src/adapters/mock/participation-ledger.ts';
import { virtualAccount, simulatedAsset, localRound } from '../src/modules/foundation/references.ts';

export const participationScope = (id = 'entry-unit', extra) => assetScope(id, extra);
export const participationInitialization = () => ({
  assets: { initializationId: 'entry-initial', initializedAtMs: 1000,
    accounts: [{ accountId: 'alice' }, { accountId: 'bob' }],
    assets: [{ assetId: 'test-u', symbol: 'TEST-U', decimals: 6 }, { assetId: 'other', symbol: 'TEST-U', decimals: 18 }],
    balances: [
      { accountId: 'alice', assetId: 'test-u', amountAtoms: '10000000' },
      { accountId: 'bob', assetId: 'test-u', amountAtoms: '20000000' },
      { accountId: 'alice', assetId: 'other', amountAtoms: '1234567890123456789' },
      { accountId: 'bob', assetId: 'other', amountAtoms: '0' },
    ] },
  round: { roundId: 'round-one', ruleVersion: 'entry-v1', assetId: 'test-u', opensAtMs: 1000, closesAtMs: 2000,
    limits: { perPurchaseTickets: '10', perAccountTickets: '15', roundTickets: '20' } },
});
export const submitCommand = (scope, requestId = 'buy-one', ticketCount = '2', accountId = 'alice', clockRevision = 0) => ({
  type: 'submit', context: { ...scope, clockRevision }, requestId, actor: virtualAccount(scope, accountId),
  round: localRound(scope, 'round-one', 'entry-v1'), asset: simulatedAsset(scope, participationInitialization().assets.assets[0]), ticketCount,
});
export const approveCommand = (scope, tx, commandId = 'approve-one', clockRevision = 0) => ({
  type: 'decide', context: { ...scope, clockRevision }, commandId, actor: tx.actor,
  transaction: tx.ref, decision: 'approve', amountAtoms: tx.amountAtoms,
});
export const executeCommand = (scope, tx, commandId = 'execute-one', clockRevision = 0) => ({
  type: 'execute', context: { ...scope, clockRevision }, commandId, transaction: tx.ref,
});
export function participationHarness(input = participationInitialization(), scope = participationScope()) {
  const store = new MemorySnapshotStore();
  new StoredAssetGenesis(store, scope).initialize(input.assets);
  const clock = new StoredVirtualClock(store, scope); clock.initialize(input.assets.initializedAtMs);
  const ledger = new StoredParticipation(store, scope); ledger.initialize(input.round);
  const advance = (toTimeMs, commandId = 'advance') => clock.advance({ commandId, context: clock.read().context,
    actor: virtualAccount(scope, 'alice'), toTimeMs, reasonCode: 'test' });
  const buy = (id = 'one', count = '2', account = 'alice') => {
    const rev = clock.read().context.clockRevision;
    const tx = ledger.apply(submitCommand(scope, id, count, account, rev)).transaction;
    ledger.apply(approveCommand(scope, tx, `approve-${id}`, rev));
    return ledger.apply(executeCommand(scope, tx, `execute-${id}`, rev)).transaction;
  };
  return { store, clock, ledger, scope, advance, buy };
}
