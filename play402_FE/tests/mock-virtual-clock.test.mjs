import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { StoredVirtualClock, budgetPeriodAt } from '../src/adapters/mock/virtual-clock.ts';
import { MemoryIntentJournal } from '../src/adapters/mock/intent-journal.ts';
import { context, scope, actor, request } from './mock-fixtures.mjs';

const setup = () => {
  const store = new MemorySnapshotStore();
  const clock = new StoredVirtualClock(store, scope);
  clock.initialize(1000);
  return { store, clock };
};
const advance = (clock, patch = {}) => ({ commandId: 'advance-1', context: clock.read().context, actor, toTimeMs: 2000, reasonCode: 'test-fast-forward', ...patch });

test('F01: clock initialization is explicit and reopening preserves time and revision', () => {
  const store = new MemorySnapshotStore();
  const clock = new StoredVirtualClock(store, scope);
  assert.throws(() => clock.read(), { code: 'NOT_FOUND' });
  clock.initialize(1000);
  clock.advance(advance(clock));
  assert.equal(new StoredVirtualClock(store, scope).read().nowMs, 2000);
  assert.equal(clock.read().context.clockRevision, 1);
  assert.throws(() => clock.initialize(0), { code: 'STALE_SNAPSHOT' });
});

test('F01: clock advancement records both times, actor and revision; duplicate retry does not advance twice', () => {
  const { clock } = setup();
  const command = advance(clock);
  const first = clock.advance(command);
  clock.advance(advance(clock, { commandId: 'advance-2', toTimeMs: 3000 }));
  const retried = clock.advance(command);
  assert.equal(retried.nowMs, 3000);
  assert.equal(retried.history.length, 2);
  assert.equal(first.history[0].fromTimeMs, 1000);
  assert.equal(first.history[0].toTimeMs, 2000);
  assert.equal(first.history[0].actor.accountId, actor.accountId);
  assert.equal(first.history[0].fromClockRevision, 0);
  assert.equal(first.history[0].toClockRevision, 1);
  assert.throws(() => clock.advance({ ...command, toTimeMs: 4000 }), { code: 'COMMAND_CONFLICT' });
});

test('F01: stale, backwards, cross-scenario and non-integer clock commands are refused', () => {
  const { clock } = setup();
  const stale = advance(clock, { commandId: 'stale' });
  clock.advance(advance(clock));
  assert.throws(() => clock.advance(stale), { code: 'CONTEXT_MISMATCH' });
  for (const patch of [{ toTimeMs: 2000 }, { toTimeMs: 1 }, { toTimeMs: 2000.5 }, { context: { ...clock.read().context, scenarioRevision: 1 } }]) {
    assert.throws(() => clock.advance(advance(clock, { commandId: 'invalid', ...patch })));
  }
  assert.equal(clock.read().nowMs, 2000);
});

test('F01/WP04: clock commit interruption leaves both time and history unchanged', () => {
  const { store, clock } = setup();
  const before = clock.read();
  const command = advance(clock);
  store.interruptNextCommit();
  assert.throws(() => clock.advance(command), { code: 'COMMIT_INTERRUPTED' });
  assert.deepEqual(clock.read(), before);
  assert.equal(clock.advance(command).nowMs, 2000);
});

test('F01/WP04: latest trusted checkpoint reopens in memory and invalidates old transaction contexts', () => {
  const { store, clock } = setup();
  const original = clock.read();
  clock.advance(advance(clock));
  const reopened = new StoredVirtualClock(new MemorySnapshotStore(JSON.parse(JSON.stringify(store.checkpoints(scope)))), scope);
  assert.deepEqual(reopened.read(), clock.read());
  const journal = new MemoryIntentJournal(scope);
  assert.throws(() => journal.register(reopened.read().context, request({ context: original.context })), { code: 'CONTEXT_MISMATCH' });
  assert.equal(journal.register(reopened.read().context, request({ context: reopened.read().context })).created, true);
  assert.equal(context.clockRevision, 0);
});

test('F01: daily budget identity does not reset for accelerated rounds or component reopening', () => {
  const schedule = { scheduleId: 'test-day', anchorMs: 1000, durationMs: 86400000 };
  const initial = budgetPeriodAt(scope, 1000, schedule);
  for (const time of [61000, 121000, 1000 + 86400000 - 1]) assert.equal(budgetPeriodAt(scope, time, schedule).budgetPeriodId, initial.budgetPeriodId);
  const next = budgetPeriodAt(scope, 1000 + 86400000, schedule);
  assert.notEqual(next.budgetPeriodId, initial.budgetPeriodId);
  assert.equal(next.ordinal, '1');
  assert.equal(budgetPeriodAt(scope, 999, schedule), null);
  assert.notEqual(budgetPeriodAt(scope, 1000, { ...schedule, durationMs: 100 }).budgetPeriodId, initial.budgetPeriodId);
});

test('F01: budget boundaries remain exact and reject invalid schedules or overflow', () => {
  const large = Number.MAX_SAFE_INTEGER - 100;
  const period = budgetPeriodAt(scope, large + 20, { scheduleId: 'large', anchorMs: large, durationMs: 10 });
  assert.equal(period.startsAtMs, large + 20);
  assert.equal(period.endsAtMs, large + 30);
  for (const durationMs of [0, -1, 0.5, '1000']) assert.throws(() => budgetPeriodAt(scope, 2000, { scheduleId: 'bad', anchorMs: 1000, durationMs }));
  assert.throws(() => budgetPeriodAt(scope, Number.MAX_SAFE_INTEGER, { scheduleId: 'overflow', anchorMs: 0, durationMs: 10 }));
});

test('WP04: reopening a clock verifies time, history and scope beyond the generic checksum', () => {
  const { store, clock } = setup();
  clock.advance(advance(clock));
  const saved = store.checkpoints(scope)[0];
  const value = JSON.parse(JSON.stringify(saved.value));
  for (const patch of [{ nowMs: 1 }, { history: [value.history[0], value.history[0]] }, { initialNowMs: 50 }, { schemaVersion: 2 }, { scope: { ...scope, scenarioRevision: 1 } }]) {
    const fresh = new MemorySnapshotStore();
    fresh.compareAndSwap(saved.key, null, { ...value, ...patch });
    fresh.compareAndSwap(saved.key, 0, { ...value, ...patch });
    assert.throws(() => new StoredVirtualClock(fresh, scope).read());
  }
});
