import { localRound, simulatedAsset, virtualAccount } from '../src/modules/foundation/references.ts';
import { participationScope } from './participation-fixtures.mjs';

export const cloneHistory = value => JSON.parse(JSON.stringify(value));

export function historyQuery(pageSize = 1) {
  const scope = participationScope('participation-source-pages');
  return cloneHistory({
    scope,
    viewer: virtualAccount(scope, 'alice'),
    round: localRound(scope, 'round-one', 'entry-v1'),
    asset: simulatedAsset(scope, { assetId: 'test-u', symbol: 'TEST-U', decimals: 6 }),
    resource: 'participation-history',
    sort: 'source-asc',
    pageSize,
  });
}

export function historyRows() {
  return [
    { sourceRecordId: 'source-row-one', transactionId: 'mock-buy-one', accountId: 'alice', roundId: 'round-one',
      ruleVersion: 'entry-v1', assetId: 'test-u', ticketCount: '2', amountAtoms: '2000000', firstTicket: '1', lastTicket: '2', recordedAtMs: 1000 },
    { sourceRecordId: 'source-row-two', transactionId: 'mock-buy-three', accountId: 'alice', roundId: 'round-one',
      ruleVersion: 'entry-v1', assetId: 'test-u', ticketCount: '1', amountAtoms: '1000000', firstTicket: '6', lastTicket: '6', recordedAtMs: 1001 },
  ];
}

function sourceIdentity() {
  return { sourceId: 'simulated-history', deploymentId: 'deployment-one', modelVersion: 'history-one', queryKey: 'alice-history' };
}

function referencePoint() {
  return { domainId: 'simulated-domain', branchId: 'branch-one', position: '100', observedAtMs: 1000 };
}

function fixedTarget() {
  return { domainId: 'simulated-domain', referenceId: 'fixed-reference-one', position: '90', branchId: 'branch-one' };
}

/** Fixture choices create expected and actual objects independently, never trust from a response. */
export function historyFixture({ rows = historyRows(), pageSize = 1 } = {}) {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const expected = {
    captureId: 'history-capture-one',
    query: historyQuery(pageSize),
    source: sourceIdentity(),
    reference: referencePoint(),
    capabilities: { fixedReference: 'supported', historical: 'supported' },
    expectedFixedView: fixedTarget(),
    requests: Array.from({ length: pageCount }, (_, index) => ({
      requestId: `request-${index + 1}`, offset: index * pageSize,
      cursor: index === 0 ? null : `page-${index + 1}`,
    })),
  };
  const packet = {
    schemaVersion: 1,
    executionKind: 'simulated-participation-history',
    captureId: 'history-capture-one',
    pages: Array.from({ length: pageCount }, (_, index) => {
      const items = cloneHistory(rows.slice(index * pageSize, (index + 1) * pageSize));
      return {
        query: historyQuery(pageSize),
        observation: {
          schemaVersion: 1,
          executionKind: 'simulated-index-source',
          binding: { scope: participationScope('participation-source-pages'), ...sourceIdentity(), requestId: `request-${index + 1}` },
          observedAtMs: 1000 + index,
          progress: referencePoint(),
          fixedView: { ...fixedTarget(), state: 'available' },
          providerSynced: null,
          response: { kind: 'complete', rows: items.map(item => item.sourceRecordId), errors: [] },
        },
        items,
        page: { offset: index * pageSize, total: rows.length, cursor: `page-${index + 1}`,
          nextCursor: index + 1 === pageCount ? null : `page-${index + 2}` },
      };
    }),
  };
  const limits = { maxBytes: 65536, maxNodes: 10000, maxDepth: 16, maxPages: 32, maxRowsPerPage: 32, maxRows: 128 };
  return cloneHistory({ expected, packet, limits });
}
