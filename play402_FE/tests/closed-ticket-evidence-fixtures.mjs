import { createHash } from 'node:crypto';
import { participationHarness, participationInitialization, participationScope } from './participation-fixtures.mjs';

export function independentCanonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(independentCanonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${independentCanonical(value[key])}`).join(',')}}`;
}

export function independentDigest(value, prefix = '') {
  return createHash('sha256').update(prefix + independentCanonical(value), 'utf8').digest('hex');
}

export function expectedTransactionId(scope, accountId, requestId) {
  const scopeKey = JSON.stringify([scope.mode, scope.schemaVersion, scope.environmentId, scope.scenarioId, scope.scenarioRevision]);
  return `local-entry-${createHash('sha256').update(JSON.stringify([scopeKey, accountId, requestId])).digest('hex')}`;
}

export function sourceFromHarness(harness, initial = participationInitialization()) {
  const checkpoints = structuredClone(harness.store.checkpoints(harness.scope));
  const definition = initial.assets.assets.find(asset => asset.assetId === initial.round.assetId);
  return {
    scope: structuredClone(harness.scope), round: structuredClone(initial.round),
    asset: { kind: 'asset', scope: structuredClone(harness.scope), origin: 'simulated', ...structuredClone(definition) },
    genesisDigest: checkpoints.find(saved => saved.key.namespace === 'asset-genesis').digest,
    checkpoints,
  };
}

export function threeBatchFixture() {
  const initial = participationInitialization();
  const harness = participationHarness(initial, participationScope('closed-ticket-fixture'));
  harness.buy('a', '2'); harness.buy('b', '3', 'bob'); harness.buy('c', '1');
  harness.advance(2000, 'cutoff');
  const source = sourceFromHarness(harness, initial);
  const entries = [
    ['alice', 'a', '2', '2000000', '1', '2'],
    ['bob', 'b', '3', '3000000', '3', '5'],
    ['alice', 'c', '1', '1000000', '6', '6'],
  ].map(([accountId, requestId, ticketCount, amountAtoms, firstTicket, lastTicket]) => ({
    transactionId: expectedTransactionId(harness.scope, accountId, requestId), accountId,
    roundId: 'round-one', ruleVersion: 'entry-v1', assetId: 'test-u',
    ticketCount, amountAtoms, firstTicket, lastTicket, recordedAtMs: 1000,
  }));
  const roster = { unitPriceAtoms: '1000000', totalTickets: '6', totalAmountAtoms: '6000000', entries };
  const sourceReferences = {};
  for (const [field, namespace] of [['genesis', 'asset-genesis'], ['clock', 'clock'], ['participation', 'participation']]) {
    const saved = source.checkpoints.find(item => item.key.namespace === namespace);
    sourceReferences[field] = { revision: saved.revision, digest: saved.digest };
  }
  const digestInput = { schemaVersion: 1, scope: source.scope, round: source.round, asset: source.asset, genesisDigest: source.genesisDigest, roster };
  const expected = {
    schemaVersion: 1, executionKind: 'simulated-closed-ticket-evidence', assurance: 'supplied-checkpoints-only',
    scope: source.scope, round: source.round, asset: source.asset, genesisDigest: source.genesisDigest,
    source: { ...sourceReferences, nowMs: 2000 }, roster,
    ticketSetDigest: independentDigest(digestInput, 'play402-closed-ticket-evidence-v1:'),
  };
  return { harness, initial, source, expected };
}

export function rechecksum(snapshot) {
  snapshot.digest = independentDigest({ schemaVersion: 1, key: snapshot.key, revision: snapshot.revision,
    valueDigest: independentDigest(snapshot.value) });
}

export function assertDeepFrozen(assert, value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertDeepFrozen(assert, child);
}
