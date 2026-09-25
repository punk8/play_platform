import assert from 'node:assert/strict';
import test from 'node:test';
import { validateParticipationPages } from '../src/adapters/index-participation-pages/index.ts';
import { parseParticipationPage } from '../src/adapters/client/participation-view-contract.ts';
import { participationHarness } from './participation-fixtures.mjs';
import { cloneHistory, historyFixture, historyRows } from './index-participation-pages-fixtures.mjs';

const check = ({ expected, packet, limits }) => validateParticipationPages(expected, packet, limits);
const failures = ['invalid', 'capacity', 'binding-mismatch', 'source-error', 'conflict', 'insufficient-evidence', 'invalid-row', 'invalid-page-chain'];

function rejected(fixture, status) {
  const result = check(fixture);
  assert.ok(failures.includes(result.status), JSON.stringify(result));
  if (status) assert.equal(result.status, status);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-participation-history');
  assert.equal(typeof result.reason, 'string');
  assert.equal('items' in result, false);
  assert.equal('pages' in result, false);
  assert.equal(JSON.stringify(result).includes('source-row-'), false);
  return result;
}

function frozenTree(value) {
  if (!value || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) frozenTree(child);
}

function threeRows() {
  const rows = historyRows();
  return [...rows, { ...rows[1], sourceRecordId: 'source-row-three', transactionId: 'mock-buy-four',
    firstTicket: '9', lastTicket: '9', recordedAtMs: 1002 }];
}

test('HP01 a personal two-page history preserves ticket gaps and distinguishes records from tickets', () => {
  const fixture = historyFixture(), before = cloneHistory(fixture);
  const result = check(fixture);
  assert.equal(result.status, 'checked');
  assert.equal(result.completion, 'supplied-chain-checked');
  assert.equal(result.sourceCoverage, 'unverified');
  assert.equal(result.rowCount, 2);
  assert.equal(result.executionKind, 'simulated-participation-history');
  assert.equal(result.schemaVersion, 1);
  assert.deepEqual(result.query, fixture.expected.query);
  assert.deepEqual(result.source, fixture.expected.source);
  assert.deepEqual(result.expectedFixedView, fixture.expected.expectedFixedView);
  assert.equal(result.captureId, fixture.expected.captureId);
  assert.deepEqual(result.pages.flatMap(page => page.items), historyRows());
  assert.equal(result.pages.flatMap(page => page.items).reduce((sum, row) => sum + BigInt(row.ticketCount), 0n), 3n);
  for (const page of result.pages) {
    assert.equal(page.diagnostic.status, 'nonempty');
    assert.equal(page.diagnostic.finality, 'unknown');
    assert.equal('observation' in page, false);
  }
  assert.deepEqual(fixture, before);
  frozenTree(result);
});

test('HP02 one complete terminal empty page is valid but absence never becomes empty success', () => {
  const empty = historyFixture({ rows: [] }), result = check(empty);
  assert.equal(result.status, 'checked');
  assert.equal(result.rowCount, 0);
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].diagnostic.status, 'empty');
  for (const value of [null, undefined, {}, { ...empty.packet, pages: [] }]) {
    rejected({ ...empty, packet: value });
  }
  const missing = historyFixture({ rows: [] });
  delete missing.packet.pages[0].observation.response;
  rejected(missing);
});

test('HP02 zero total cannot be stretched into multiple empty continuation pages', () => {
  const fixture = historyFixture({ rows: [] });
  const first = fixture.packet.pages[0], second = cloneHistory(first);
  first.page.nextCursor = 'page-2';
  second.page.cursor = 'page-2';
  second.observation.binding.requestId = 'request-2';
  fixture.packet.pages.push(second);
  fixture.expected.requests.push({ requestId: 'request-2', offset: 0, cursor: 'page-2' });
  rejected(fixture, 'invalid-page-chain');
});

test('HP03 full query binding is checked on both empty and nonempty pages', () => {
  const changes = [
    query => { query.scope.scenarioId = 'other-scenario'; },
    query => { query.viewer.accountId = 'bob'; },
    query => { query.round.roundId = 'round-two'; },
    query => { query.round.ruleVersion = 'entry-v2'; },
    query => { query.asset.assetId = 'other-u'; },
    query => { query.asset.symbol = 'OTHER-U'; },
    query => { query.asset.decimals = 18; },
  ];
  for (const rows of [[], historyRows()]) for (const change of changes) {
    const fixture = historyFixture({ rows });
    change(fixture.packet.pages[0].query);
    rejected(fixture);
  }
});

test('HP04 canonical positive amounts and inclusive ticket ranges are never coerced or repaired', () => {
  const changes = [
    row => { row.amountAtoms = 2000000; },
    row => { row.amountAtoms = 2.5; },
    row => { row.amountAtoms = '02000000'; },
    row => { row.amountAtoms = '-2000000'; },
    row => { row.amountAtoms = '2e6'; },
    row => { row.amountAtoms = '2000001'; },
    row => { row.ticketCount = '0'; },
    row => { row.firstTicket = '0'; },
    row => { row.lastTicket = '3'; },
    row => { row.recordedAtMs = -1; },
    row => { row.recordedAtMs = Number.MAX_SAFE_INTEGER + 1; },
  ];
  for (const change of changes) {
    const fixture = historyFixture();
    change(fixture.packet.pages[0].items[0]);
    rejected(fixture);
  }
});

test('HP04 exact values beyond safe number range remain valid with the trusted simulated precision', () => {
  const count = 9007199254740993123456789n;
  const row = { ...historyRows()[0], ticketCount: count.toString(), amountAtoms: (count * 1000000n).toString(),
    firstTicket: '1', lastTicket: count.toString(), recordedAtMs: 2000 };
  const fixture = historyFixture({ rows: [row] });
  assert.equal(check(fixture).status, 'checked');
  assert.deepEqual(check(fixture).pages[0].items[0], row);
  assert.ok(row.recordedAtMs > fixture.packet.pages[0].observation.observedAtMs);
});

test('HP05 capture and individual request bindings cannot be replaced by the same query key', () => {
  const mutations = [
    fixture => { fixture.packet.captureId = 'old-capture'; },
    fixture => { fixture.packet.pages[1].observation.binding.requestId = 'old-request'; },
    fixture => { fixture.packet.pages[1].query.pageSize = 2; },
    fixture => { fixture.packet.pages[1].query.viewer.accountId = 'bob'; },
    fixture => { fixture.expected.requests[1].offset = 0; },
    fixture => { fixture.expected.requests[1].cursor = 'another-cursor'; },
  ];
  for (const mutate of mutations) {
    const fixture = historyFixture();
    mutate(fixture);
    rejected(fixture);
  }
  const repeated = historyFixture();
  repeated.expected.requests[1].requestId = 'request-1';
  repeated.packet.pages[1].observation.binding.requestId = 'request-1';
  assert.equal(check(repeated).status, 'checked');
});

test('HP06 technical source IDs must match business rows in both identity and order', () => {
  const different = historyFixture();
  different.packet.pages[0].observation.response.rows = ['other-row'];
  rejected(different);
  const reordered = historyFixture({ pageSize: 2 });
  reordered.packet.pages[0].observation.response.rows.reverse();
  rejected(reordered);
  const extra = historyFixture();
  extra.packet.pages[0].observation.response.rows.push('extra-row');
  rejected(extra);
});

test('HP07 an otherwise valid source error rejects all supplied business rows', () => {
  for (const index of [0, 1]) for (const kind of ['partial-error', 'query-error', 'not-ready', 'unavailable']) {
    const fixture = historyFixture(), page = fixture.packet.pages[index];
    page.observation.response = { kind, rows: kind === 'partial-error' ? page.items.map(row => row.sourceRecordId) : null,
      errors: kind === 'partial-error' || kind === 'query-error' ? ['query-error'] : [] };
    rejected(fixture, 'source-error');
  }
});

test('HP08 single, empty and multiple pages independently require supported fixed historical evidence', () => {
  for (const rows of [[], historyRows().slice(0, 1), historyRows()]) {
    for (const capability of ['fixedReference', 'historical']) for (const state of ['unknown', 'unsupported']) {
      const fixture = historyFixture({ rows });
      fixture.expected.capabilities[capability] = state;
      rejected(fixture, 'insufficient-evidence');
    }
    for (const change of [
      page => { page.observation.fixedView = null; },
      page => { page.observation.fixedView.referenceId = null; },
      page => { page.observation.fixedView.state = 'unavailable'; },
      page => { page.observation.fixedView.position = null; },
      page => { page.observation.fixedView.branchId = null; },
    ]) {
      const fixture = historyFixture({ rows });
      change(fixture.packet.pages[0]);
      rejected(fixture, 'insufficient-evidence');
    }
  }
});

test('HP09 independent expected anchors reject unanimous wrong versions including single and empty pages', () => {
  for (const rows of [[], historyRows().slice(0, 1), historyRows()]) {
    for (const field of ['domainId', 'referenceId', 'position', 'branchId']) {
      const fixture = historyFixture({ rows });
      for (const page of fixture.packet.pages) page.observation.fixedView[field] = field === 'position' ? '91' : 'other-anchor';
      rejected(fixture, 'conflict');
    }
  }
  for (const field of ['sourceId', 'deploymentId', 'modelVersion', 'queryKey']) {
    const fixture = historyFixture();
    fixture.packet.pages[1].observation.binding[field] = 'another-identity';
    rejected(fixture);
  }
  const invalidated = historyFixture();
  invalidated.packet.pages[0].observation.fixedView.state = 'invalidated';
  rejected(invalidated, 'conflict');
});

test('HP09 intermediate unknown anchors cannot hide a nonadjacent known branch or position conflict', () => {
  for (const field of ['branchId', 'position']) {
    const fixture = historyFixture({ rows: threeRows() });
    fixture.expected.expectedFixedView[field] = null;
    fixture.packet.pages[1].observation.fixedView[field] = null;
    fixture.packet.pages[2].observation.fixedView[field] = field === 'position' ? '91' : 'branch-two';
    rejected(fixture, 'conflict');
  }
});

test('HP10 page chains reject missing, repeated, cyclic, shifted or prematurely ended pages', () => {
  const changes = [
    fixture => { fixture.packet.pages.pop(); },
    fixture => { fixture.packet.pages[1].page.cursor = 'page-1'; fixture.packet.pages[0].page.nextCursor = 'page-1'; fixture.expected.requests[1].cursor = 'page-1'; },
    fixture => { fixture.packet.pages[1].page.nextCursor = 'page-1'; },
    fixture => { fixture.packet.pages[1].page.offset = 2; },
    fixture => { fixture.packet.pages[0].page.offset = 1; },
    fixture => { fixture.packet.pages[0].page.nextCursor = null; },
    fixture => { fixture.packet.pages[1].page.total = 3; },
    fixture => { fixture.packet.pages[1].page.cursor = 'skipped-page'; },
    fixture => { fixture.packet.pages[1].items = []; fixture.packet.pages[1].observation.response.rows = []; },
    fixture => { fixture.expected.requests.push({ requestId: 'unused', offset: 2, cursor: 'unused-page' }); },
  ];
  for (const change of changes) {
    const fixture = historyFixture();
    change(fixture);
    rejected(fixture);
  }
});

test('HP10 each page has the exact bounded slice size without underfilling an intermediate page', () => {
  const fixture = historyFixture({ rows: threeRows(), pageSize: 2 });
  assert.equal(check(fixture).status, 'checked');
  const moved = fixture.packet.pages[0].items.pop();
  fixture.packet.pages[0].observation.response.rows.pop();
  fixture.packet.pages[1].items.unshift(moved);
  fixture.packet.pages[1].observation.response.rows.unshift(moved.sourceRecordId);
  rejected(fixture);
});

test('HP11 global duplicate record, mock transaction and overlapping ticket ranges reject the entire group', () => {
  const changes = [
    fixture => { fixture.packet.pages[1].items[0].sourceRecordId = 'source-row-one'; fixture.packet.pages[1].observation.response.rows = ['source-row-one']; },
    fixture => { fixture.packet.pages[1].items[0].transactionId = 'mock-buy-one'; },
    fixture => { fixture.packet.pages[1].items[0].firstTicket = '2'; fixture.packet.pages[1].items[0].lastTicket = '2'; },
  ];
  for (const change of changes) {
    const fixture = historyFixture();
    change(fixture);
    rejected(fixture, 'invalid-row');
  }
});

test('HP12 cross-page ticket order and time cannot regress but equal timestamps are valid', () => {
  const reversed = historyFixture({ rows: historyRows().reverse() });
  rejected(reversed, 'invalid-row');
  const time = historyFixture();
  time.packet.pages[1].items[0].recordedAtMs = 999;
  rejected(time, 'invalid-row');
  const equal = historyFixture();
  equal.packet.pages[1].items[0].recordedAtMs = 1000;
  assert.equal(check(equal).status, 'checked');
});

test('HP13 structurally consistent omitted records remain unverified against independent fixture coverage', () => {
  const independentlyExpectedIds = ['source-row-one', 'source-row-two', 'source-row-three'];
  const allRows = threeRows();
  const supplied = historyFixture({ rows: [allRows[0], allRows[2]] });
  const result = check(supplied);
  assert.equal(result.status, 'checked');
  assert.equal(result.sourceCoverage, 'unverified');
  assert.equal(result.completion, 'supplied-chain-checked');
  const suppliedIds = result.pages.flatMap(page => page.items.map(row => row.sourceRecordId));
  assert.notDeepEqual(suppliedIds, independentlyExpectedIds);
  assert.deepEqual(independentlyExpectedIds.filter(id => !suppliedIds.includes(id)), ['source-row-two']);
  assert.equal('authorized' in result, false);
  assert.equal('verified' in result, false);
});

test('HP14 results are detached, recursively immutable and repeatable without treating a new head as a new fixed view', () => {
  const fixture = historyFixture(), result = check(fixture);
  assert.equal(result.status, 'checked');
  assert.deepEqual(check(fixture), result);
  const saved = cloneHistory(result);
  fixture.packet.pages[0].items[0].amountAtoms = '9000000';
  fixture.expected.query.viewer.accountId = 'bob';
  assert.deepEqual(result, saved);
  frozenTree(result);
  assert.throws(() => { result.pages[0].items[0].amountAtoms = '1'; }, TypeError);
  const advanced = historyFixture();
  advanced.packet.pages[1].observation.progress.position = '120';
  advanced.packet.pages[1].observation.observedAtMs = 2000;
  const later = check(advanced);
  assert.equal(later.status, 'checked');
  assert.deepEqual(later.expectedFixedView, historyFixture().expected.expectedFixedView);
  assert.equal(later.pages[1].diagnostic.progress.state, 'observed-ahead');
  assert.equal(later.pages[1].diagnostic.finality, 'unknown');
});

test('HP15 all explicit capacities are enforced without truncation', () => {
  for (const [field, value] of [['maxBytes', 64], ['maxNodes', 2], ['maxDepth', 1], ['maxPages', 1], ['maxRows', 1]]) {
    const fixture = historyFixture();
    fixture.limits[field] = value;
    rejected(fixture, 'capacity');
  }
  const perPage = historyFixture({ pageSize: 2 });
  perPage.limits.maxRowsPerPage = 1;
  rejected(perPage, 'capacity');
  for (const key of Object.keys(historyFixture().limits)) for (const value of [0, -1, 1.5, '2', null]) {
    const fixture = historyFixture();
    fixture.limits[key] = value;
    rejected(fixture);
  }
});

test('HP15 nested accessors and cycles are rejected without executing ordinary getters', () => {
  let getterCalls = 0;
  const accessor = historyFixture();
  Object.defineProperty(accessor.packet.pages[1].items[0], 'amountAtoms', {
    enumerable: true, get() { getterCalls += 1; return '1000000'; },
  });
  rejected(accessor, 'invalid');
  assert.equal(getterCalls, 0);
  const cyclic = historyFixture();
  cyclic.packet.pages[0].items[0].cycle = cyclic.packet;
  rejected(cyclic, 'invalid');
  const thrown = historyFixture();
  thrown.packet = new Proxy({}, { ownKeys() { throw new Error('private-provider-secret'); } });
  const result = rejected(thrown, 'invalid');
  assert.equal(JSON.stringify(result).includes('private-provider-secret'), false);
});

test('HP15 required fields cannot be omitted and extra root, page, row or trusted fields are rejected', () => {
  const selectors = [
    fixture => fixture.expected,
    fixture => fixture.expected.query,
    fixture => fixture.expected.source,
    fixture => fixture.expected.expectedFixedView,
    fixture => fixture.expected.requests[0],
    fixture => fixture.packet,
    fixture => fixture.packet.pages[0],
    fixture => fixture.packet.pages[0].page,
    fixture => fixture.packet.pages[0].items[0],
    fixture => fixture.limits,
  ];
  for (const select of selectors) {
    const keys = Object.keys(select(historyFixture()));
    for (const key of keys) {
      const fixture = historyFixture();
      delete select(fixture)[key];
      rejected(fixture);
    }
    const extra = historyFixture();
    select(extra).unexpected = 'not-accepted';
    rejected(extra);
  }
});

test('HP16 checked history is not an old local snapshot and cannot gain trust from fake legacy fields', () => {
  const fixture = historyFixture(), result = check(fixture);
  const binding = { round: fixture.expected.query.round, asset: fixture.expected.query.asset };
  assert.equal(result.status, 'checked');
  assert.throws(() => parseParticipationPage(result, binding));
  assert.throws(() => parseParticipationPage(result.pages[0], binding));
  for (const mutate of [
    page => { page.items[0].eventId = `local-entry-event-${'a'.repeat(64)}`; },
    page => { page.items[0].eventType = 'local.participation-recorded'; },
    page => { page.checkpoint = { sourceDigest: 'a'.repeat(64), journalRevision: 9, clockRevision: 0, observedAtMs: 1000 }; },
    page => { page.observation.verified = true; },
  ]) {
    const changed = historyFixture();
    mutate(changed.packet.pages[0]);
    rejected(changed);
  }
});

test('HP17 failing history validation does not alter confirmed in-memory transactions, tickets, balances or input data', () => {
  const harness = participationHarness();
  const transaction = harness.buy('independent-confirmed', '2');
  assert.equal(transaction.status, 'confirmed');
  const beforeLedger = cloneHistory(harness.ledger.read());
  const fixture = historyFixture();
  fixture.packet.pages[1].items[0].amountAtoms = '1';
  const beforeInput = cloneHistory(fixture);
  rejected(fixture, 'invalid-row');
  assert.deepEqual(harness.ledger.read(), beforeLedger);
  assert.equal(harness.ledger.read().transactions.find(item => item.ref.id === transaction.ref.id).status, 'confirmed');
  assert.deepEqual(fixture, beforeInput);
});

test('HP18 deserialized packets are checked anew and internally consistent edits are not authenticity evidence', () => {
  const fixture = cloneHistory(historyFixture());
  assert.equal(check(fixture).status, 'checked');
  const wrongExpectation = cloneHistory(fixture);
  wrongExpectation.expected.query.viewer.accountId = 'bob';
  rejected(wrongExpectation);
  const corruptRow = cloneHistory(fixture);
  corruptRow.packet.pages[1].items[0].ticketCount = '2';
  rejected(corruptRow, 'invalid-row');
  const corruptPage = cloneHistory(fixture);
  corruptPage.packet.pages[1].page.offset = 0;
  rejected(corruptPage);
  const selfConsistent = cloneHistory(fixture);
  selfConsistent.packet.pages[1].items[0].transactionId = 'different-but-well-formed-mock-transaction';
  const result = check(selfConsistent);
  assert.equal(result.status, 'checked');
  assert.equal(result.sourceCoverage, 'unverified');
  assert.equal(result.completion, 'supplied-chain-checked');
  assert.equal('authorization' in result, false);
  assert.equal('snapshotId' in result, false);
  assert.equal('accessSlot' in result, false);
});
