import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryIntentJournal } from '../src/adapters/mock/intent-journal.ts';
import { virtualAccount, mockTransaction } from '../src/modules/foundation/references.ts';
import { context, scope, request, receipt, observation } from './mock-fixtures.mjs';

const setup = () => {
  const journal = new MemoryIntentJournal(scope);
  const transaction = journal.register(context, request()).transaction;
  return { journal, transaction };
};
const failure = (fn, code) => assert.throws(fn, { code });

test('FT04: repeated requests return the original immutable intent with one journal entry', () => {
  const journal = new MemoryIntentJournal(scope);
  const first = journal.register(context, request({ parameters: { b: '2', a: '1' } }));
  const retry = journal.register(context, request({ parameters: { a: '1', b: '2' }, createdAtMs: 2000 }));
  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(retry.transaction, first.transaction);
  assert.equal(journal.size, 1);
  assert.equal(first.transaction.status, 'awaiting-confirmation');
  assert.equal(first.transaction.intent.executionKind, 'no-funds-test');
});

test('FT04: same request ID with different parameters or rules conflicts without mutation', () => {
  const { journal, transaction } = setup();
  for (const patch of [{ parameters: { marker: 'changed' } }, { ruleVersion: 'technical-v2' }]) {
    failure(() => journal.register(context, request(patch)), 'IDEMPOTENCY_CONFLICT');
    assert.equal(journal.get(transaction.ref), transaction);
  }
});

test('FT04: request scope includes actor and action; new request IDs allow legitimate repeats', () => {
  const { journal } = setup();
  for (const patch of [{ requestId: 'request-2' }, { actor: virtualAccount(scope, 'bob') }, { actionType: 'test.other' }]) {
    assert.equal(journal.register(context, request(patch)).created, true);
  }
  assert.equal(journal.size, 4);
});

test('FT01/FT04: context validation rejects stale writes but clock changes do not duplicate an intent', () => {
  const { journal, transaction } = setup();
  const newer = { ...context, clockRevision: 1 };
  failure(() => journal.register(newer, request()), 'CONTEXT_MISMATCH');
  assert.equal(journal.register(newer, request({ context: newer })).transaction, transaction);
  failure(() => journal.register({ ...context, scenarioRevision: 1 }, request()), 'CONTEXT_MISMATCH');
  failure(() => journal.register(context, request({ actor: virtualAccount({ ...scope, scenarioId: 'other' }, 'alice') })), 'CONTEXT_MISMATCH');
  const other = new MemoryIntentJournal({ ...scope, scenarioRevision: 1 });
  assert.equal(other.size, 0);
});

test('FT05: submitted and unknown never imply success; resolution uses the original transaction', () => {
  const { journal, transaction } = setup();
  const submitted = journal.observe(observation(transaction.ref, 'submitted', 0));
  assert.equal(submitted.status, 'submitted');
  const unknown = journal.observe(observation(transaction.ref, 'unknown', 1, { reasonCode: 'test-timeout' }));
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.receipt, undefined);
  assert.equal(journal.register(context, request()).transaction, unknown);
  const confirmed = journal.observe(observation(transaction.ref, 'confirmed', 2, { receipt: receipt(transaction.ref) }));
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.version, 3);
  assert.equal(journal.size, 1);
  assert.equal(confirmed.ref, transaction.ref);
  assert.equal('balance' in confirmed, false);
  assert.equal('tickets' in confirmed, false);
});

test('FT05: rejection cannot later become a successful execution', () => {
  const { journal, transaction } = setup();
  const rejected = journal.observe(observation(transaction.ref, 'rejected', 0, { reasonCode: 'test-user-rejected' }));
  assert.equal(rejected.receipt, undefined);
  failure(() => journal.observe(observation(transaction.ref, 'submitted', 1)), 'INVALID_TRANSITION');
  assert.equal(journal.get(transaction.ref), rejected);
});

test('FT05: failed outcomes require a matching failure receipt, not a timeout reason', () => {
  const { journal, transaction } = setup();
  journal.observe(observation(transaction.ref, 'submitted', 0));
  failure(() => journal.observe(observation(transaction.ref, 'failed', 1, { reasonCode: 'test-timeout' })), 'INVALID_INPUT');
  failure(() => journal.observe(observation(transaction.ref, 'failed', 1, { receipt: receipt(transaction.ref) })), 'INVALID_INPUT');
  const failed = journal.observe(observation(transaction.ref, 'failed', 1, { receipt: receipt(transaction.ref, { outcome: 'failed' }) }));
  assert.equal(failed.status, 'failed');
  assert.equal(journal.register(context, request()).transaction, failed);
});

test('FT04/FT05: identical observations are idempotent; ID reuse with changed data conflicts', () => {
  const { journal, transaction } = setup();
  const submitted = observation(transaction.ref, 'submitted', 0);
  journal.observe(submitted);
  const unknown = journal.observe(observation(transaction.ref, 'unknown', 1, { reasonCode: 'test-timeout' }));
  assert.equal(journal.observe(submitted), unknown);
  assert.equal(unknown.history.length, 2);
  failure(() => journal.observe({ ...submitted, observedAtMs: 9999 }), 'EVENT_CONFLICT');
});

test('FT05: stale concurrent observations and backwards timestamps are rejected atomically', () => {
  const { journal, transaction } = setup();
  const submitted = journal.observe(observation(transaction.ref, 'submitted', 0));
  failure(() => journal.observe(observation(transaction.ref, 'unknown', 0, { eventId: 'late', reasonCode: 'test-timeout' })), 'STALE_VERSION');
  failure(() => journal.observe(observation(transaction.ref, 'unknown', 1, { observedAtMs: 500, reasonCode: 'test-timeout' })), 'INVALID_INPUT');
  assert.equal(journal.get(transaction.ref), submitted);
});

test('FT05: receipt format and transaction binding reject inconsistent evidence', () => {
  const { journal, transaction } = setup();
  journal.observe(observation(transaction.ref, 'submitted', 0));
  for (const bad of [
    receipt(mockTransaction(scope, 'other-tx')),
    receipt(transaction.ref, { executionKind: 'payment' }),
    receipt(transaction.ref, { blockNumber: '1.5' }),
    receipt(transaction.ref, { blockHash: '' }),
  ]) failure(() => journal.observe(observation(transaction.ref, 'confirmed', 1, { receipt: bad })), 'INVALID_INPUT');
  failure(() => journal.observe(observation(mockTransaction(scope, 'missing'), 'submitted', 0)), 'NOT_FOUND');
  failure(() => journal.get(mockTransaction({ ...scope, scenarioId: 'other' }, 'missing')), 'CONTEXT_MISMATCH');
});

test('FT05 partial: retracting an observed receipt preserves evidence and never resubmits', () => {
  const { journal, transaction } = setup();
  journal.observe(observation(transaction.ref, 'submitted', 0));
  journal.observe(observation(transaction.ref, 'confirmed', 1, { receipt: receipt(transaction.ref) }));
  failure(() => journal.observe(observation(transaction.ref, 'retracted', 2, { receiptId: 'wrong' })), 'INVALID_INPUT');
  const retracted = journal.observe(observation(transaction.ref, 'retracted', 2, { receiptId: 'receipt-1' }));
  assert.equal(retracted.status, 'retracted');
  assert.equal(retracted.receipt, undefined);
  assert.equal(retracted.history[1].receipt.receiptId, 'receipt-1');
  failure(() => journal.observe(observation(transaction.ref, 'submitted', 3)), 'INVALID_TRANSITION');
});

test('WP03: journal history can be serialized and replayed into a fresh memory instance', () => {
  const { journal, transaction } = setup();
  journal.observe(observation(transaction.ref, 'submitted', 0));
  const state = journal.observe(observation(transaction.ref, 'unknown', 1, { reasonCode: 'test-timeout' }));
  const replay = new MemoryIntentJournal(scope);
  replay.register(context, JSON.parse(JSON.stringify(request())));
  for (const item of JSON.parse(JSON.stringify(state.history))) replay.observe(item);
  assert.deepEqual(replay.get(transaction.ref), state);
  assert.ok(Object.isFrozen(state.history));
  assert.ok(Object.isFrozen(state.intent.parameters));
  // This is pure-data replay, not persistent storage or process-crash recovery.
});

test('review regression: parameter limits apply to the payload, not digest wrapper metadata', () => {
  let deep = null;
  for (let i = 0; i < 16; i++) deep = [deep];
  for (const parameters of ['x'.repeat(65534), deep]) {
    const journal = new MemoryIntentJournal(scope);
    const input = request({ parameters });
    const first = journal.register(context, input);
    assert.equal(first.created, true);
    assert.equal(journal.register(context, input).transaction, first.transaction);
  }
});

test('WP03: complete no-funds transition matrix rejects all unapproved shortcuts', () => {
  const allowed = {
    submitted: ['awaiting-confirmation'], rejected: ['awaiting-confirmation'],
    unknown: ['submitted', 'unknown'], confirmed: ['submitted', 'unknown'],
    failed: ['submitted', 'unknown'], retracted: ['confirmed', 'failed'],
  };
  const states = ['awaiting-confirmation', 'submitted', 'unknown', 'rejected', 'confirmed', 'failed', 'retracted'];
  for (const from of states) {
    for (const type of Object.keys(allowed)) {
      const { journal, transaction } = setup();
      if (from === 'rejected') journal.observe(observation(transaction.ref, 'rejected', 0, { reasonCode: 'test-rejected' }));
      if (!['awaiting-confirmation', 'rejected'].includes(from)) journal.observe(observation(transaction.ref, 'submitted', 0));
      if (from === 'unknown') journal.observe(observation(transaction.ref, 'unknown', 1, { reasonCode: 'test-offline' }));
      if (['confirmed', 'failed', 'retracted'].includes(from)) {
        const outcome = from === 'failed' ? 'failed' : 'confirmed';
        journal.observe(observation(transaction.ref, outcome, 1, { receipt: receipt(transaction.ref, { outcome }) }));
      }
      if (from === 'retracted') journal.observe(observation(transaction.ref, 'retracted', 2, { receiptId: 'receipt-1' }));
      const before = journal.get(transaction.ref);
      const extra = ['unknown', 'rejected'].includes(type) ? { reasonCode: 'test-reason' }
        : ['confirmed', 'failed'].includes(type) ? { receipt: receipt(transaction.ref, { outcome: type }) }
          : type === 'retracted' ? { receiptId: 'receipt-1' } : {};
      const next = observation(transaction.ref, type, before.version, extra);
      if (allowed[type].includes(from)) {
        assert.equal(journal.observe(next).status, type, `${from} -> ${type}`);
      } else {
        failure(() => journal.observe(next), 'INVALID_TRANSITION');
        assert.equal(journal.get(transaction.ref), before);
      }
    }
  }
});

test('WP03: duplicate confirmation cannot add a second result and stale metadata cannot regress it', () => {
  const { journal, transaction } = setup();
  journal.observe(observation(transaction.ref, 'submitted', 0));
  const input = observation(transaction.ref, 'confirmed', 1, { receipt: receipt(transaction.ref) });
  const confirmed = journal.observe(input);
  assert.equal(journal.observe(input), confirmed);
  failure(() => journal.observe({ ...input, eventId: 'second-result', expectedVersion: 2 }), 'INVALID_TRANSITION');
  assert.equal(journal.get(transaction.ref).history.length, 2);
});

test('WP03: malformed or precomputed client fields cannot become registered intent facts', () => {
  const journal = new MemoryIntentJournal(scope);
  for (const patch of [
    { parametersDigest: 'client-chosen' }, { executionKind: 'payment' },
    { createdAtMs: -1 }, { requestId: '' }, { actor: { ...request().actor, kind: 'chain-account' } },
    { parameters: undefined }, { context: { ...context, mode: 'testnet' } },
  ]) assert.throws(() => journal.register(context, request(patch)));
  assert.equal(journal.size, 0);
  const input = request({ parameters: { array: ['original'] } });
  const { transaction } = journal.register(context, input);
  input.parameters.array[0] = 'changed';
  assert.equal(transaction.intent.parameters.array[0], 'original');
  assert.equal(journal.get(mockTransaction(scope, 'unregistered')), undefined);
});
