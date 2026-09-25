import { event, scope } from './mock-fixtures.mjs';
import { mockTransaction } from '../src/modules/foundation/references.ts';

export const anchor = Object.freeze({ blockNumber: '0', blockHash: 'mock-root' });
export const block = (hash, number, parentHash, markers = []) => ({
  scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', completeness: 'sealed',
  blockNumber: String(number), blockHash: hash, parentHash,
  events: markers.map((marker, i) => event({
    blockNumber: String(number), blockHash: hash, parentHash,
    transaction: mockTransaction(scope, `tx-${hash}-${i}`), transactionIndex: i, logIndex: i,
    payload: { marker },
  })),
});
export const snapshotKey = (namespace = 'test-original', recordId = 'one') => ({ scope, namespace, recordId });
