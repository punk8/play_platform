import { parseLocalContext, scenarioScope } from '../src/modules/foundation/context.ts';
import { virtualAccount, mockTransaction } from '../src/modules/foundation/references.ts';

// No-funds technical fixtures, not an adopted payment or reward policy.
export const context = parseLocalContext({
  mode: 'local-mock', environmentId: 'test-local', schemaVersion: 1,
  scenarioId: 'journal-fixture', scenarioRevision: 0, clockRevision: 0,
});
export const scope = scenarioScope(context);
export const actor = virtualAccount(scope, 'alice');
export const request = (patch = {}) => ({
  context, actor, requestId: 'request-1', actionType: 'test.noop',
  ruleVersion: 'technical-v1', parameters: { marker: 'one' }, createdAtMs: 1000, ...patch,
});
export const receipt = (transaction, patch = {}) => ({
  receiptId: 'receipt-1', transaction, executionKind: 'no-funds-test',
  outcome: 'confirmed', blockNumber: '1', blockHash: 'mock-block-a', ...patch,
});
export const observation = (transaction, type, expectedVersion, patch = {}) => ({
  eventId: `observation-${expectedVersion + 1}`, transaction, type,
  expectedVersion, observedAtMs: 1001 + expectedVersion, ...patch,
});
export const event = (patch = {}) => ({
  sourceKind: 'local-mock', executionKind: 'no-funds-test', scope,
  blockNumber: '1', blockHash: 'mock-block-a', parentHash: 'mock-root',
  transaction: mockTransaction(scope, 'tx-one'), transactionIndex: 0, logIndex: 0,
  eventType: 'test.marker-recorded', payloadVersion: 1, ruleVersion: 'technical-v1',
  payload: { marker: 'one' }, ...patch,
});
