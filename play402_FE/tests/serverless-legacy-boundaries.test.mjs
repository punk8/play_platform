import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { LocalReadService } from '../src/server/local-view/service.ts';
import { parseParticipationPage } from '../src/adapters/client/participation-view-contract.ts';
import { clientParticipationSetup, clone } from './client-participation-fixtures.mjs';
import { viewHarness, testCode } from './local-view-fixtures.mjs';

// Match the runtime dependency instance when injecting class-based service errors.
const { MockQueryError } = createRequire(import.meta.url)('../src/adapters/mock/query-errors.ts');

// Characterize the existing local transport. These are not hosted-adapter acceptance tests.
const legacyQueryFailures = [
  ['SOURCE_NOT_READY', 409, 'NOT_READY'],
  ['CURSOR_UNAVAILABLE', 409, 'CURSOR_UNAVAILABLE'],
  ['SOURCE_UNAVAILABLE', 503, 'QUERY_FAILED'],
  ['SOURCE_INVALID', 503, 'QUERY_FAILED'],
  ['QUERY_MISMATCH', 503, 'QUERY_FAILED'],
  ['QUERY_CAPACITY_EXCEEDED', 503, 'QUERY_FAILED'],
  ['INTERNAL_ERROR', 503, 'QUERY_FAILED'],
];

for (const [sourceCode, status, code] of legacyQueryFailures) {
  test(`SA02 legacy ticket transport maps ${sourceCode} to ${code}`, async t => {
    const h = await viewHarness();
    const before = h.store.checkpoints(h.scope);
    const failure = new MockQueryError(sourceCode);
    failure.message = 'test-private-provider-message';
    failure.stack = 'test-private-provider-stack';
    const service = new LocalReadService({
      ...h.reader,
      entries: () => ({ read: async () => { throw failure; } }),
    }, h.metadata, testCode);
    t.after(() => { service.close(); h.service.close(); });
    const cookie = await h.login(service), request = h.entries();
    assert.deepEqual(await service.handle(request, cookie), {
      status,
      body: { schemaVersion: 1, requestId: request.requestId, ok: false, error: { code } },
    });
    assert.deepEqual(h.store.checkpoints(h.scope), before);
    assert.deepEqual(h.reads, []);
  });
}

for (const sourceCode of ['SOURCE_NOT_READY', 'SOURCE_UNAVAILABLE']) {
  test(`SA02 ${sourceCode} does not rewrite a confirmed transaction as a failure`, async t => {
    const h = await viewHarness(false);
    const transaction = h.buy('unsynced-purchase', '2');
    const before = h.store.checkpoints(h.scope);
    const service = new LocalReadService({
      ...h.reader,
      entries: () => ({ read: async () => { throw new MockQueryError(sourceCode); } }),
    }, h.metadata, testCode);
    t.after(() => { service.close(); h.service.close(); });
    const cookie = await h.login(service);
    const failedPage = await service.handle(h.entries(), cookie);
    assert.equal(failedPage.body.ok, false);
    assert.equal(failedPage.body.error.code, sourceCode === 'SOURCE_NOT_READY' ? 'NOT_READY' : 'QUERY_FAILED');

    const request = h.body('transaction', { accountId: 'alice', transactionId: transaction.ref.id });
    const observed = await service.handle(request, cookie);
    assert.deepEqual(observed, {
      status: 200,
      body: { schemaVersion: 1, requestId: request.requestId, ok: true, data: h.transactionResult(transaction) },
    });
    assert.equal(observed.body.data.transaction.status, 'confirmed');
    assert.equal(observed.body.data.recordSync.state, 'not-synced');
    assert.deepEqual(h.reads, ['transaction']);
    assert.deepEqual(h.store.checkpoints(h.scope), before);
  });
}

test('SA02 hosted metadata requires a separate contract instead of relabeling a local page', async () => {
  const h = await clientParticipationSetup();
  const page = await h.page(), before = h.store.checkpoints(h.scope);
  assert.deepEqual(parseParticipationPage(clone(page), h.binding()), page);
  const changes = [
    value => { value.source = { kind: 'hosted-subgraph', finality: 'unknown' }; },
    value => { value.snapshot.projectionVersion = 'hosted-subgraph-v1'; },
    value => { value.snapshot.checkpoint = { blockNumber: '100', blockHash: null }; },
    value => { value.snapshot.syncAtCapture = { state: 'unknown' }; },
  ];
  for (const change of changes) {
    const candidate = clone(page);
    change(candidate);
    assert.throws(() => parseParticipationPage(candidate, h.binding()));
  }
  assert.deepEqual(h.store.checkpoints(h.scope), before);
});
