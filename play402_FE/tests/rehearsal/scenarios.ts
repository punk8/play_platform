import assert from 'node:assert/strict';
import { virtualAccount } from '../../src/modules/foundation/references';
import { queryFailure } from '../../src/adapters/mock/query-errors';
import { MemoryMarkerQuery } from '../../src/adapters/mock/marker-query';
import { MemoryBlockArchive } from '../../src/adapters/mock/block-archive';
import { MarkerProjection } from '../../src/adapters/mock/marker-projection';
import { createHarness, advance, registerMarker, submit, confirmMarker, sync, request,
  assertMarkerLinks, intentInput, rawBlock, reopenHarness } from './harness';
import type { RehearsalCase } from './runner';

export const rehearsalCases: readonly RehearsalCase[] = Object.freeze([
  { id: 'success', run() {
    const h = createHarness('success');
    const tx = registerMarker(h, 'one', 'marker-one');
    submit(h, tx);
    advance(h, 'confirm-time', 1500);
    const block = confirmMarker(h, tx, 'block-one', 'mock-root', '1');
    const projection = sync(h, 'index-one', block.blockHash);
    const ticket = h.gate.begin(request(h, 'view-one'));
    const page = h.query.read(h.scope, ticket.request);
    const accepted = h.gate.receivePage(ticket, page);
    assert.equal(accepted.kind, 'accepted');
    if (accepted.kind !== 'accepted') throw new Error('Expected accepted page.');
    // Consume synchronously. A verdict is not a promise to permit a later UI write.
    assert.deepEqual(accepted.page.items, projection.state.rows);
    assert.equal(page.items[0].eventId, block.events[0].eventId);
    assert.equal(page.items[0].marker, 'marker-one');
    assert.equal(page.snapshot.observedAtMs, 1500);
    assert.equal(page.snapshot.executionKind, 'no-funds-test');
    assert.equal(h.journal.get(tx.ref)!.status, 'confirmed');
    assert.equal(h.gate.receivePage(ticket, page).kind, 'ignored');
    assertMarkerLinks(h);
    return { transactions: h.journal.size, indexedMarkers: page.page.total,
      clockRevision: h.clock.read().context.clockRevision, acceptedOnce: true };
  } },
  { id: 'index-delay-and-retries', run() {
    const h = createHarness('index-delay-and-retries');
    const tx = registerMarker(h, 'one', 'marker-one');
    const block = confirmMarker(h, tx, 'block-one', 'mock-root', '1');
    const before = h.query.read(h.scope, request(h, 'before-index'));
    assert.equal(h.journal.get(tx.ref)!.status, 'confirmed');
    assert.equal(before.page.total, 0);
    const duplicate = h.journal.register(h.clock.read().context, intentInput(tx));
    assert.equal(duplicate.created, false);
    for (const observation of h.journal.get(tx.ref)!.history) h.journal.observe(observation);
    assert.equal(h.journal.get(tx.ref)!.version, 2);
    for (const event of rawBlock(block).events) assert.equal(h.inbox.ingest(event).duplicate, true);
    assert.deepEqual(h.archive.add(rawBlock(block)), block);
    const command = { requestId: 'index-one', targetHead: 'block-one', expectedRevision: 0 };
    const indexed = h.projection.sync(command);
    assert.deepEqual(h.projection.sync(command), indexed);
    const historical = h.query.read(h.scope, request(h, 'same-snapshot', { cursor: before.page.cursor }));
    assert.equal(historical.page.total, 0);
    const fresh = h.query.read(h.scope, request(h, 'refresh'));
    assert.equal(fresh.page.total, 1);
    assert.equal(h.journal.size, 1);
    assert.equal(h.inbox.size, 1);
    assert.equal(h.archive.size, 1);
    assert.equal(indexed.revision, 1);
    assertMarkerLinks(h);
    return { transactions: h.journal.size, sourceEvents: h.inbox.size,
      historicalTotal: historical.page.total, refreshedTotal: fresh.page.total, projectionRevision: indexed.revision };
  } },
  { id: 'unknown-and-clock', run() {
    const h = createHarness('unknown-and-clock');
    const tx = registerMarker(h, 'one', 'marker-one');
    const submitted = submit(h, tx);
    h.journal.observe({ eventId: 'unknown-one', transaction: tx.ref, type: 'unknown',
      expectedVersion: submitted.version, observedAtMs: h.clock.read().nowMs, reasonCode: 'test-timeout' });
    const unknown = h.journal.get(tx.ref);
    advance(h, 'long-wait', 1000000);
    assert.deepEqual(h.journal.get(tx.ref), unknown);
    assert.equal(h.journal.size, 1);
    assert.equal(h.query.read(h.scope, request(h, 'still-empty')).page.total, 0);
    confirmMarker(h, tx, 'block-one', 'mock-root', '1');
    sync(h, 'index-one', 'block-one');
    const confirmed = h.journal.get(tx.ref)!;
    assert.equal(confirmed.status, 'confirmed');
    assert.deepEqual(confirmed.history.map(({ type }) => type), ['submitted', 'unknown', 'confirmed']);
    assert.equal(confirmed.updatedAtMs, 1000000);
    assert.equal(h.projection.read()!.state.rows.length, 1);
    assertMarkerLinks(h);
    return { transactions: h.journal.size, observationCount: confirmed.history.length,
      nowMs: h.clock.read().nowMs, timeDidNotResolveOutcome: true };
  } },
  { id: 'interrupted-projection', run() {
    const h = createHarness('interrupted-projection');
    const tx = registerMarker(h, 'one', 'marker-one');
    confirmMarker(h, tx, 'block-one', 'mock-root', '1');
    const before = h.projection.read();
    const oldPage = h.query.read(h.scope, request(h, 'before-interruption'));
    const command = { requestId: 'index-one', targetHead: 'block-one', expectedRevision: 0 };
    h.store.interruptNextCommit();
    assert.throws(() => h.projection.sync(command), { code: 'COMMIT_INTERRUPTED' });
    assert.deepEqual(h.projection.read(), before);
    assert.equal(h.archive.size, 1);
    assert.equal(h.journal.get(tx.ref)!.status, 'confirmed');
    const after = h.projection.sync(command);
    assert.deepEqual(h.projection.sync(command), after);
    assert.equal(after.revision, 1);
    assert.equal(after.state.audit.length, 2);
    assert.equal(after.state.rows.length, 1);
    assert.equal(h.query.read(h.scope, request(h, 'old-again', { cursor: oldPage.page.cursor })).page.total, 0);
    assert.equal(h.query.read(h.scope, request(h, 'fresh')).page.total, 1);
    assertMarkerLinks(h);
    return { failedCommitLeftRevision: before!.revision, recoveredRevision: after.revision,
      recoveredMarkers: after.state.rows.length, sourceBlocksRetained: h.archive.size };
  } },
  { id: 'branch-switch', run() {
    const h = createHarness('branch-switch');
    const a = registerMarker(h, 'branch-a', 'marker-a');
    confirmMarker(h, a, 'block-a', 'mock-root', '1');
    sync(h, 'index-a', 'block-a');
    const oldPage = h.query.read(h.scope, request(h, 'view-a'));
    advance(h, 'branch-time', 2000);
    const b = registerMarker(h, 'branch-b', 'marker-b');
    confirmMarker(h, b, 'block-b', 'mock-root', '1');
    const newProjection = sync(h, 'select-b', 'block-b');
    const currentA = h.journal.get(a.ref)!;
    // Explicit fixture observations: projection head changes do not retract a journal automatically.
    assert.equal(currentA.status, 'confirmed');
    h.journal.observe({ eventId: 'retract-a', transaction: a.ref, type: 'retracted',
      expectedVersion: currentA.version, observedAtMs: 2000, receiptId: currentA.receipt!.receiptId });
    const audit = newProjection.state.audit.at(-1)!;
    assert.deepEqual(audit.detached, ['block-a']);
    assert.deepEqual(audit.attached, ['block-b']);
    assert.equal(audit.commonAncestor, 'mock-root');
    assert.equal(h.journal.get(a.ref)!.receipt, undefined);
    assert.equal(h.journal.get(a.ref)!.history[1].receipt!.blockHash, 'block-a');
    assert.equal(h.journal.get(b.ref)!.status, 'confirmed');
    const historical = h.query.read(h.scope, request(h, 'historical-a', { cursor: oldPage.page.cursor }));
    const fresh = h.query.read(h.scope, request(h, 'latest-b'));
    assert.equal(historical.items[0].marker, 'marker-a');
    assert.equal(fresh.items[0].marker, 'marker-b');
    assert.equal(h.archive.size, 2);
    assertMarkerLinks(h);
    const reopened = reopenHarness(h);
    assert.equal(reopened.journal.get(a.ref)!.status, 'retracted');
    // Historical detached blocks are required even though the latest head only uses B.
    const missingA = new MemoryBlockArchive(h.scope, h.archive.anchor);
    missingA.add(rawBlock(h.blocks[1]));
    assert.throws(() => new MarkerProjection(h.store, missingA, 'rehearsal-markers').read(), { code: 'SOURCE_MISSING' });
    return { retainedBranches: h.archive.size, latestMarker: fresh.items[0].marker,
      historicalMarker: historical.items[0].marker, retractionHistoryRetained: true };
  } },
  { id: 'checkpoint-reopen', run() {
    const h = createHarness('checkpoint-reopen');
    const tx = registerMarker(h, 'one', 'marker-one');
    advance(h, 'confirmation-time', 2000);
    confirmMarker(h, tx, 'block-one', 'mock-root', '1');
    sync(h, 'index-one', 'block-one');
    const page = h.query.read(h.scope, request(h, 'before-reopen'));
    const oldCheckpoints = h.store.checkpoints(h.scope);
    const reopened = reopenHarness(h);
    assert.notEqual(reopened.store, h.store);
    assert.deepEqual(reopened.journal.get(tx.ref), h.journal.get(tx.ref));
    assert.throws(() => reopened.query.read(reopened.scope, request(reopened, 'old-cursor', { cursor: page.page.cursor })), { code: 'CURSOR_UNAVAILABLE' });
    assert.deepEqual(reopened.query.read(reopened.scope, request(reopened, 'new-query')).items, page.items);
    advance(reopened, 'after-reopen', 3000);
    assert.equal(h.clock.read().nowMs, 2000);
    assert.deepEqual(h.store.checkpoints(h.scope), oldCheckpoints);
    return { reopenedTransactions: reopened.journal.size, reopenedSourceBlocks: reopened.archive.size,
      originalNowMs: h.clock.read().nowMs, reopenedNowMs: reopened.clock.read().nowMs, oldCursorRejected: true };
  } },
  { id: 'late-client-responses', run() {
    const h = createHarness('late-client-responses');
    confirmMarker(h, registerMarker(h, 'one', 'marker-one'), 'block-one', 'mock-root', '1');
    sync(h, 'index-one', 'block-one');
    const first = h.gate.begin(request(h, 'reused-request'));
    const firstPage = h.query.read(h.scope, first.request);
    const second = h.gate.begin(request(h, 'reused-request', { viewer: virtualAccount(h.scope, 'bob') }));
    const secondPage = h.query.read(h.scope, second.request);
    const third = h.gate.begin(request(h, 'reused-request'));
    const thirdPage = h.query.read(h.scope, third.request);
    assert.equal(h.gate.receivePage(first, firstPage).kind, 'ignored');
    assert.equal(h.gate.receiveError(first, queryFailure('reused-request', new Error('late'))).kind, 'ignored');
    assert.equal(h.gate.receivePage(second, secondPage).kind, 'ignored');
    assert.equal(h.gate.receiveTransportFailure(second).kind, 'ignored');
    const accepted = h.gate.receivePage(third, thirdPage);
    assert.equal(accepted.kind, 'accepted');
    if (accepted.kind !== 'accepted') throw new Error('Expected latest response.');
    assert.equal(accepted.page.snapshot.snapshotId, thirdPage.snapshot.snapshotId);
    assert.equal(accepted.page.query.viewer.accountId, 'alice');
    const disconnected = h.gate.begin(request(h, 'disconnect'));
    const disconnectedPage = h.query.read(h.scope, disconnected.request);
    h.gate.invalidate();
    assert.equal(h.gate.receivePage(disconnected, disconnectedPage).kind, 'ignored');
    return { staleResponsesIgnored: 5, acceptedAccount: accepted.page.query.viewer.accountId, repeatedIdIsolated: true };
  } },
  { id: 'context-isolation', run() {
    const h = createHarness('context-isolation');
    const foreign = createHarness('foreign-context');
    const tx = registerMarker(h, 'one', 'marker-one');
    const before = h.journal.get(tx.ref);
    advance(h, 'new-clock', 2000);
    assert.throws(() => h.journal.register(h.clock.read().context, intentInput(tx)), { code: 'CONTEXT_MISMATCH' });
    const foreignTx = registerMarker(foreign, 'foreign', 'marker-foreign');
    const foreignBlock = confirmMarker(foreign, foreignTx, 'foreign-block', 'mock-root', '1');
    assert.throws(() => h.journal.register(h.clock.read().context, intentInput(foreignTx)), { code: 'CONTEXT_MISMATCH' });
    assert.throws(() => h.inbox.ingest(rawBlock(foreignBlock).events[0]), { code: 'CONTEXT_MISMATCH' });
    assert.throws(() => h.archive.add(rawBlock(foreignBlock)), { code: 'CONTEXT_MISMATCH' });
    assert.throws(() => h.query.read(h.scope, request(foreign, 'foreign-query')), { code: 'CONTEXT_MISMATCH' });
    assert.deepEqual(h.journal.get(tx.ref), before);
    assert.equal(h.journal.size, 1);
    assert.equal(h.inbox.size, 0);
    assert.equal(h.archive.size, 0);
    assert.equal(h.projection.read()!.state.rows.length, 0);
    // A current-context retry finds the existing intent; it does not rewrite its historical context.
    assert.equal(registerMarker(h, 'one', 'marker-one').intent.context.clockRevision, 0);
    return { rejectedOperations: 5, retainedTransactions: h.journal.size,
      sourceEvents: h.inbox.size, clockRevision: h.clock.read().context.clockRevision };
  } },
  { id: 'fixed-pages-and-offline', run() {
    const h = createHarness('fixed-pages-and-offline');
    for (let i = 1; i <= 3; i++) {
      confirmMarker(h, registerMarker(h, `tx-${i}`, `marker-${i}`), `block-${i}`, i === 1 ? 'mock-root' : `block-${i - 1}`, String(i));
    }
    sync(h, 'index-three', 'block-3');
    const firstRequest = request(h, 'first');
    const firstTicket = h.gate.begin(firstRequest);
    const first = h.query.read(h.scope, firstRequest);
    assert.equal(h.gate.receivePage(firstTicket, first).kind, 'accepted');
    assert.deepEqual(first.items.map(({ marker }) => marker), ['marker-1', 'marker-2']);
    confirmMarker(h, registerMarker(h, 'tx-4', 'marker-4'), 'block-4', 'block-3', '4');
    sync(h, 'index-four', 'block-4');
    h.availability.online = false;
    const continuation = request(h, 'second', { cursor: first.page.nextCursor });
    const ticket = h.gate.begin(continuation, first);
    const second = h.query.read(h.scope, continuation);
    assert.equal(second.snapshot.snapshotId, first.snapshot.snapshotId);
    assert.equal(second.page.total, 3);
    assert.deepEqual(second.items.map(({ marker }) => marker), ['marker-3']);
    assert.equal(h.gate.receivePage(ticket, second).kind, 'accepted');
    const offline = request(h, 'offline-refresh');
    const offlineTicket = h.gate.begin(offline);
    let response: ReturnType<typeof queryFailure> | undefined;
    try { h.query.read(h.scope, offline); } catch (error) { response = queryFailure(offline.requestId, error); }
    assert.equal(response?.error.code, 'SOURCE_UNAVAILABLE');
    const failure = h.gate.receiveError(offlineTicket, response);
    assert.equal(failure.kind, 'accepted-error');
    h.availability.online = true;
    const refreshed = h.query.read(h.scope, request(h, 'fresh'));
    assert.equal(refreshed.page.total, 4);
    h.query.release(h.scope, continuation);
    assert.throws(() => h.query.read(h.scope, continuation), { code: 'CURSOR_UNAVAILABLE' });
    assert.equal(h.projection.read()!.state.rows.length, 4);
    assertMarkerLinks(h);
    return { historicalTotal: second.page.total, refreshedTotal: refreshed.page.total,
      offlineError: response!.error.code, explicitReleaseLeavesProjection: true };
  } },
  { id: 'rejected-and-failed', run() {
    const h = createHarness('rejected-and-failed');
    const rejected = registerMarker(h, 'rejected', 'marker-rejected');
    h.journal.observe({ eventId: 'reject-one', transaction: rejected.ref, type: 'rejected',
      expectedVersion: 0, observedAtMs: 1000, reasonCode: 'test-user-rejected' });
    const failed = submit(h, registerMarker(h, 'failed', 'marker-failed'));
    h.journal.observe({ eventId: 'fail-one', transaction: failed.ref, type: 'failed',
      expectedVersion: failed.version, observedAtMs: 1000,
      receipt: { receiptId: 'failure-receipt', transaction: failed.ref, executionKind: 'no-funds-test',
        outcome: 'failed', blockNumber: '1', blockHash: 'failure-block' } });
    for (const tx of [rejected, failed]) {
      assert.throws(() => confirmMarker(h, tx, 'success-block', 'mock-root', '1'), { code: 'INVALID_TRANSITION' });
    }
    assert.equal(h.inbox.size, 0);
    assert.equal(h.archive.size, 0);
    const page = h.query.read(h.scope, request(h, 'view-empty'));
    assert.equal(page.page.total, 0);
    assert.equal(h.journal.get(rejected.ref)!.status, 'rejected');
    assert.equal(h.journal.get(failed.ref)!.status, 'failed');
    // Query source errors remain explicit; failure is not silently represented as an empty success.
    const notReady = new MemoryMarkerQuery({ read: () => null }, h.scope,
      { maxSnapshots: 1, maxPageSize: 2 }, () => 1000);
    assert.throws(() => notReady.read(h.scope, request(h, 'uninitialized')), { code: 'SOURCE_NOT_READY' });
    return { transactions: h.journal.size, rejected: 1, failed: 1, successfulMarkers: page.page.total };
  } },
].map((item) => Object.freeze(item)));
