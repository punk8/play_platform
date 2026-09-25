import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectClosedTicketEvidence, locateClosedTicket } from '../src/adapters/closed-ticket-evidence/index.ts';
import { participationHarness, participationInitialization, participationScope, submitCommand, approveCommand, executeCommand } from './participation-fixtures.mjs';
import { threeBatchFixture, sourceFromHarness, expectedTransactionId, assertDeepFrozen, independentDigest, rechecksum } from './closed-ticket-evidence-fixtures.mjs';

function errorCode(code) {
  return error => error.name === 'ClosedTicketEvidenceError' && error.code === code;
}

test('CE01: three confirmed batches produce the exact independently specified closed evidence', () => {
  const { source, expected } = threeBatchFixture();
  assert.equal(expected.genesisDigest, 'd8074c71f5a744f06d2d6c642a0d1fd90cc3311af7d3f40abf24f58d74300e68');
  assert.equal(expected.ticketSetDigest, '86aa4c1be8c767d54bea30e90965e2976376c69dafd2d0a003adb8054fe340a6');
  assert.deepEqual(inspectClosedTicketEvidence(source), expected);
});

test('CE02: first, interior, batch-boundary and final tickets identify the original purchase', () => {
  const { source, expected } = threeBatchFixture();
  for (const [ticketNumber, accountId, requestId, firstTicket, lastTicket] of [
    ['1', 'alice', 'a', '1', '2'], ['2', 'alice', 'a', '1', '2'],
    ['3', 'bob', 'b', '3', '5'], ['5', 'bob', 'b', '3', '5'], ['6', 'alice', 'c', '6', '6'],
  ]) {
    assert.deepEqual(locateClosedTicket({ source, ticketNumber }), { evidence: expected,
      ticket: { ticketNumber, accountId, transactionId: expectedTransactionId(source.scope, accountId, requestId), firstTicket, lastTicket } });
  }
});

test('CE04: valid open evidence is rejected, and the exact cutoff is sufficient without writes', () => {
  const h = participationHarness(); h.buy();
  const openSource = sourceFromHarness(h); const before = structuredClone(h.store.checkpoints(h.scope));
  assert.throws(() => inspectClosedTicketEvidence(openSource), errorCode('ROUND_NOT_CLOSED'));
  assert.deepEqual(h.store.checkpoints(h.scope), before);
  h.advance(2000);
  const closedSource = sourceFromHarness(h); const closedBefore = structuredClone(h.store.checkpoints(h.scope));
  assert.equal(inspectClosedTicketEvidence(closedSource).source.nowMs, 2000);
  assert.deepEqual(h.store.checkpoints(h.scope), closedBefore);
});

test('CE09: an altered expected round or complete asset binding cannot inspect another configuration', () => {
  const { source } = threeBatchFixture();
  for (const change of [s => s.round.ruleVersion = 'other', s => s.round.closesAtMs++,
    s => s.round.limits.perPurchaseTickets = '11', s => s.asset.symbol = 'OTHER',
    s => s.asset.decimals = 18, s => s.genesisDigest = '0'.repeat(64)]) {
    const input = structuredClone(source); change(input);
    assert.throws(() => inspectClosedTicketEvidence(input), errorCode('INVALID_EVIDENCE'));
  }
});

test('CE06: later clock and failed late participation change evidence position but not ticket rights', () => {
  const { source, harness, initial } = threeBatchFixture(); const original = inspectClosedTicketEvidence(source);
  const tx = harness.ledger.apply(submitCommand(harness.scope, 'late', '2', 'bob', 1)).transaction;
  harness.ledger.apply(approveCommand(harness.scope, tx, 'approve-late', 1));
  const failed = harness.ledger.apply(executeCommand(harness.scope, tx, 'execute-late', 1)).transaction;
  assert.equal(failed.receipt.reason, 'ROUND_CLOSED'); harness.advance(2500, 'later');
  const later = inspectClosedTicketEvidence(sourceFromHarness(harness, initial));
  assert.deepEqual(later.roster, original.roster); assert.equal(later.ticketSetDigest, original.ticketSetDigest);
  assert.notDeepEqual(later.source, original.source); assert.equal(later.source.participation.revision, 12);
  assert.equal(later.source.clock.revision, 2); assert.equal(later.source.nowMs, 2500);
});

test('CE13: an empty closed round has exact zero facts and no ticket owner, not a special-round action', () => {
  const h = participationHarness(); h.advance(2000); const source = sourceFromHarness(h);
  const evidence = inspectClosedTicketEvidence(source);
  assert.deepEqual(evidence.roster, { unitPriceAtoms: '1000000', totalTickets: '0', totalAmountAtoms: '0', entries: [] });
  assert.equal(evidence.assurance, 'supplied-checkpoints-only');
  assert.throws(() => locateClosedTicket({ source, ticketNumber: '1' }), errorCode('TICKET_OUT_OF_RANGE'));
});

test('CE03: huge ticket intervals preserve every integer above the JavaScript safe-number limit', () => {
  const initial = participationInitialization(); const count = '9007199254740993';
  initial.assets.balances[0].amountAtoms = '9007199254740993000000';
  initial.round.limits = { perPurchaseTickets: count, perAccountTickets: count, roundTickets: count };
  const h = participationHarness(initial); h.buy('huge', count); h.advance(2000);
  const source = sourceFromHarness(h, initial); const evidence = inspectClosedTicketEvidence(source);
  assert.equal(evidence.roster.totalTickets, count); assert.equal(evidence.roster.totalAmountAtoms, '9007199254740993000000');
  assert.equal(evidence.roster.entries.length, 1);
  for (const ticketNumber of ['9007199254740992', count]) {
    assert.deepEqual(locateClosedTicket({ source, ticketNumber }).ticket, { ticketNumber, accountId: 'alice',
      transactionId: expectedTransactionId(h.scope, 'alice', 'huge'), firstTicket: '1', lastTicket: count });
  }
  assert.throws(() => locateClosedTicket({ source, ticketNumber: '9007199254740994' }), errorCode('TICKET_OUT_OF_RANGE'));
});

test('CE11: inspection and lookup deeply freeze detached outputs and never alter supplied or live state', () => {
  const { source, harness } = threeBatchFixture(); const original = structuredClone(source);
  const before = structuredClone(harness.store.checkpoints(harness.scope));
  const evidence = inspectClosedTicketEvidence(source); const result = locateClosedTicket({ source, ticketNumber: '3' });
  assertDeepFrozen(assert, evidence); assertDeepFrozen(assert, result);
  assert.deepEqual(source, original); assert.deepEqual(harness.store.checkpoints(harness.scope), before);
  source.round.closesAtMs = 9000; source.checkpoints.length = 0;
  assert.equal(evidence.round.closesAtMs, 2000); assert.equal(result.ticket.accountId, 'bob');
  assert.throws(() => result.ticket.accountId = 'alice', TypeError);
});

test('CE07: checkpoint order is irrelevant and lookup selection never enters ticket-set identity', () => {
  const { source, expected } = threeBatchFixture();
  for (const order of [[0, 1, 2], [2, 0, 1], [1, 2, 0], [2, 1, 0]]) {
    const reordered = { ...source, checkpoints: order.map(index => source.checkpoints[index]) };
    assert.deepEqual(inspectClosedTicketEvidence(reordered), expected);
    assert.equal(locateClosedTicket({ source: reordered, ticketNumber: '6' }).evidence.ticketSetDigest, expected.ticketSetDigest);
  }
  assert.equal(locateClosedTicket({ source, ticketNumber: '1' }).evidence.ticketSetDigest,
    locateClosedTicket({ source, ticketNumber: '3' }).evidence.ticketSetDigest);
});

test('CE05: pending, approved, rejected and failed late intentions never enter a closed roster', () => {
  const { source, expected, harness } = threeBatchFixture();
  const pending = harness.ledger.apply(submitCommand(harness.scope, 'pending', '1', 'alice', 1)).transaction;
  const approved = harness.ledger.apply(submitCommand(harness.scope, 'approved', '1', 'bob', 1)).transaction;
  harness.ledger.apply(approveCommand(harness.scope, approved, 'decision-approved', 1));
  const rejected = harness.ledger.apply(submitCommand(harness.scope, 'rejected', '1', 'alice', 1)).transaction;
  harness.ledger.apply({ type: 'decide', context: { ...harness.scope, clockRevision: 1 }, commandId: 'decision-rejected',
    actor: rejected.actor, transaction: rejected.ref, decision: 'reject' });
  const late = harness.ledger.apply(submitCommand(harness.scope, 'failed', '1', 'bob', 1)).transaction;
  harness.ledger.apply(approveCommand(harness.scope, late, 'decision-failed', 1));
  harness.ledger.apply(executeCommand(harness.scope, late, 'execution-failed', 1));
  const state = harness.ledger.read();
  assert.equal(state.transactions.find(tx => tx.ref.id === pending.ref.id).status, 'awaiting-confirmation');
  assert.equal(state.transactions.find(tx => tx.ref.id === approved.ref.id).status, 'approved');
  assert.equal(state.transactions.find(tx => tx.ref.id === rejected.ref.id).status, 'rejected');
  assert.equal(state.transactions.find(tx => tx.ref.id === late.ref.id).receipt.reason, 'ROUND_CLOSED');
  const evidence = inspectClosedTicketEvidence(sourceFromHarness(harness));
  assert.deepEqual(evidence.roster, expected.roster); assert.equal(evidence.ticketSetDigest, expected.ticketSetDigest);
  assert.deepEqual(inspectClosedTicketEvidence(source), expected);
});

test('CE15: a self-consistent older participation prefix can pass but never claims live completeness', () => {
  const h = participationHarness(); h.buy('first', '2');
  const originalPrefix = structuredClone(h.store.checkpoints(h.scope).find(saved => saved.key.namespace === 'participation'));
  h.buy('later-valid', '3', 'bob'); h.advance(2000);
  const latest = sourceFromHarness(h); const older = structuredClone(latest);
  older.checkpoints[older.checkpoints.findIndex(saved => saved.key.namespace === 'participation')] = originalPrefix;
  const prefixEvidence = inspectClosedTicketEvidence(older); const latestEvidence = inspectClosedTicketEvidence(latest);
  assert.equal(prefixEvidence.roster.totalTickets, '2'); assert.equal(latestEvidence.roster.totalTickets, '5');
  assert.equal(prefixEvidence.source.participation.revision, 3); assert.equal(latestEvidence.source.participation.revision, 6);
  assert.equal(prefixEvidence.assurance, 'supplied-checkpoints-only'); assert.equal(latestEvidence.assurance, 'supplied-checkpoints-only');
  assert.notEqual(prefixEvidence.ticketSetDigest, latestEvidence.ticketSetDigest);
  assert.throws(() => locateClosedTicket({ source: older, ticketNumber: '3' }), errorCode('TICKET_OUT_OF_RANGE'));
  assert.equal(locateClosedTicket({ source: latest, ticketNumber: '3' }).ticket.accountId, 'bob');
});

test('CE07: changed valid successful rights produce a distinct independently calculated digest', () => {
  const { source, expected } = threeBatchFixture();
  const h = participationHarness(participationInitialization(), participationScope('closed-ticket-fixture'));
  h.buy('a', '3'); h.buy('b', '3', 'bob'); h.buy('c', '1'); h.advance(2000, 'cutoff');
  const changed = sourceFromHarness(h); const evidence = inspectClosedTicketEvidence(changed);
  assert.deepEqual(evidence.roster.entries.map(entry => [entry.accountId, entry.firstTicket, entry.lastTicket]),
    [['alice', '1', '3'], ['bob', '4', '6'], ['alice', '7', '7']]);
  assert.equal(evidence.roster.totalAmountAtoms, '7000000');
  assert.notEqual(evidence.ticketSetDigest, expected.ticketSetDigest);
  const independentRoster = { unitPriceAtoms: '1000000', totalTickets: '7', totalAmountAtoms: '7000000',
    entries: expected.roster.entries.map((entry, index) => ({ ...entry,
      ...(index === 0 ? { ticketCount: '3', amountAtoms: '3000000', lastTicket: '3' } :
        index === 1 ? { firstTicket: '4', lastTicket: '6' } : { firstTicket: '7', lastTicket: '7' }) })) };
  assert.equal(evidence.ticketSetDigest, independentDigest({ schemaVersion: 1, scope: source.scope, round: source.round,
    asset: source.asset, genesisDigest: source.genesisDigest, roster: independentRoster }, 'play402-closed-ticket-evidence-v1:'));
});

test('CE10: modified saved success fields fail replay even after the checksum is recomputed', () => {
  const { source } = threeBatchFixture();
  for (const change of [receipt => receipt.firstTicket = '2', receipt => receipt.lastTicket = '9',
    receipt => receipt.amountAtoms = '1', receipt => receipt.accountId = 'bob', receipt => receipt.recordedAtMs = 2000]) {
    const corrupted = structuredClone(source);
    const participation = corrupted.checkpoints.find(saved => saved.key.namespace === 'participation');
    change(participation.value.records[2].result.receipt); rechecksum(participation);
    assert.throws(() => inspectClosedTicketEvidence(corrupted), errorCode('INVALID_EVIDENCE'));
  }
});

test('CE10: corrupt original checksum, history time and duplicate execution cannot masquerade as valid evidence', () => {
  const { source } = threeBatchFixture();
  for (const change of [saved => saved.digest = 'f'.repeat(64), saved => { saved.value.records[2].atMs = 2000; rechecksum(saved); },
    saved => { saved.value.records.push(structuredClone(saved.value.records[2])); saved.revision++; rechecksum(saved); }]) {
    const corrupted = structuredClone(source); change(corrupted.checkpoints.find(saved => saved.key.namespace === 'participation'));
    assert.throws(() => inspectClosedTicketEvidence(corrupted), errorCode('INVALID_EVIDENCE'));
  }
});

test('CE12: lookup accepts only canonical positive integer strings and distinguishes out-of-range tickets', () => {
  const { source } = threeBatchFixture();
  for (const ticketNumber of ['0', '-1', '+1', '01', '1.0', '1e0', '', ' 1', '1 ', 1, 1n, null, undefined, false]) {
    assert.throws(() => locateClosedTicket({ source, ticketNumber }), errorCode('INVALID_EVIDENCE'));
  }
  for (const ticketNumber of ['7', '999999999999999999999999999999999999']) {
    assert.throws(() => locateClosedTicket({ source, ticketNumber }), errorCode('TICKET_OUT_OF_RANGE'));
  }
});

test('CE04/CE12: validation precedes cutoff, while valid lookup on open evidence never becomes an out-of-range claim', () => {
  const h = participationHarness(); const source = sourceFromHarness(h);
  assert.throws(() => locateClosedTicket({ source, ticketNumber: '0' }), errorCode('INVALID_EVIDENCE'));
  assert.throws(() => locateClosedTicket({ source, ticketNumber: '100' }), errorCode('ROUND_NOT_CLOSED'));
  const wrong = structuredClone(source); wrong.round.limits.roundTickets = '19';
  assert.throws(() => inspectClosedTicketEvidence(wrong), errorCode('INVALID_EVIDENCE'));
});

test('CE13: one account with multiple valid batches retains each purchase without deciding a draw policy', () => {
  const h = participationHarness(); h.buy('first', '2'); h.buy('second', '3'); h.advance(2000);
  const source = sourceFromHarness(h); const evidence = inspectClosedTicketEvidence(source);
  assert.deepEqual(evidence.roster.entries.map(entry => [entry.accountId, entry.firstTicket, entry.lastTicket]),
    [['alice', '1', '2'], ['alice', '3', '5']]);
  assert.equal(locateClosedTicket({ source, ticketNumber: '3' }).ticket.transactionId, expectedTransactionId(h.scope, 'alice', 'second'));
  assert.deepEqual(Object.keys(evidence).sort(), ['schemaVersion', 'executionKind', 'assurance', 'scope', 'round', 'asset',
    'genesisDigest', 'source', 'roster', 'ticketSetDigest'].sort());
});

test('CE04: valid not-yet-open evidence is not accepted merely because it contains no tickets', () => {
  const initial = participationInitialization(); initial.round.opensAtMs = 1500;
  const h = participationHarness(initial); const source = sourceFromHarness(h, initial);
  assert.throws(() => inspectClosedTicketEvidence(source), errorCode('ROUND_NOT_CLOSED'));
  h.advance(3000); const evidence = inspectClosedTicketEvidence(sourceFromHarness(h, initial));
  assert.equal(evidence.source.nowMs, 3000); assert.equal(evidence.roster.totalTickets, '0');
});

test('CE03: configured zero and eighteen decimal assets use exact unit prices without changing ticket meaning', () => {
  for (const [precision, unitPriceAtoms, totalAmountAtoms] of [[0, '1', '3'], [18, '1000000000000000000', '3000000000000000000']]) {
    const initial = participationInitialization(); initial.assets.assets[0].decimals = precision;
    initial.assets.balances[0].amountAtoms = totalAmountAtoms;
    const h = participationHarness(initial);
    const input = { ...submitCommand(h.scope, 'precision', '3'), asset: sourceFromHarness(h, initial).asset };
    const tx = h.ledger.apply(input).transaction; h.ledger.apply(approveCommand(h.scope, tx));
    h.ledger.apply(executeCommand(h.scope, tx)); h.advance(2000);
    const source = sourceFromHarness(h, initial); const evidence = inspectClosedTicketEvidence(source);
    assert.equal(evidence.roster.unitPriceAtoms, unitPriceAtoms); assert.equal(evidence.roster.totalAmountAtoms, totalAmountAtoms);
    assert.equal(evidence.roster.totalTickets, '3'); assert.equal(locateClosedTicket({ source, ticketNumber: '3' }).ticket.lastTicket, '3');
  }
});
