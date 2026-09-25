import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { clone, taskFixture, expectedResult, deferred } from './bounded-technical-task-fixtures.mjs';

// Keep the runner, stores, and private error brand in one module-loader graph.
const require = createRequire(import.meta.url);
const { createTechnicalTaskBinding, MemoryTechnicalTaskCheckpointStore, MemoryTechnicalTaskEffectStore,
  BoundedTechnicalTaskRunner } = require('../src/server/bounded-technical-task/index.ts');
const { fail } = require('../src/server/bounded-technical-task/errors.ts');

function frozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) frozen(child);
}

function setup(fixture = taskFixture(), clock = () => 0) {
  const checkpoint = new MemoryTechnicalTaskCheckpointStore(fixture.config);
  const effect = new MemoryTechnicalTaskEffectStore(fixture.config);
  const runner = new BoundedTechnicalTaskRunner(checkpoint, effect, fixture.config, clock);
  return { fixture, checkpoint, effect, runner };
}

function check(actual, expected) {
  assert.deepEqual(actual, expected); frozen(actual);
  assert.doesNotMatch(JSON.stringify(actual), /private|sensitive|provider\.example/);
}

function withPorts(harness, overrides = {}, clock = () => 0) {
  const calls = [];
  function method(store, name) {
    return async (...args) => {
      const key = `${store}.${name}`; calls.push(key);
      return overrides[key] ? overrides[key](...args) : harness[store][name](...args);
    };
  }
  return { calls, runner: new BoundedTechnicalTaskRunner(
    { read: method('checkpoint', 'read'), recordCompletion: method('checkpoint', 'recordCompletion') },
    { observe: method('effect', 'observe'), ensureReceipt: method('effect', 'ensureReceipt') },
    harness.fixture.config, clock) };
}

function interrupted(fixture, { status = 'recoverable', reason = 'budget-exhausted', checkpoint = 'unstarted',
  confirmedEffect = null, portCalls, applyCalls = 0, elapsedMs = 0 } = {}) {
  return expectedResult(fixture, { status, reason,
    progress: { confirmedEffect, checkpoint, remainingEffects: confirmedEffect === null ? null : 1 - confirmedEffect },
    usage: { portCalls, applyCalls, elapsedMs }, receipt: confirmedEffect === 1 ? fixture.receipt : null });
}

test('BT01 constructors bind without calling ports clocks or creating a receipt', async () => {
  const fixture = taskFixture(); let calls = 0;
  const forbidden = () => { calls++; throw Error('private unwanted operation'); };
  new BoundedTechnicalTaskRunner({ read: forbidden, recordCompletion: forbidden },
    { observe: forbidden, ensureReceipt: forbidden }, fixture.config, forbidden);
  assert.equal(calls, 0);
  const { checkpoint, effect } = setup(fixture);
  assert.deepEqual(await checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await effect.snapshot(), fixture.effect);
});

test('BT02 abc identity and the complete canonical binding match independent vectors', () => {
  const fixture = taskFixture(), binding = createTechnicalTaskBinding(fixture.config);
  assert.equal(binding.fixtureDigest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual(binding, fixture.binding); frozen(binding);
});

test('BT03 one complete invocation produces exactly one receipt and separate checkpoint', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  check(await runner.invoke(fixture.context, fixture.request), expectedResult(fixture));
  assert.deepEqual(await checkpoint.snapshot(), { ...fixture.checkpoint, completion: fixture.receipt });
  assert.deepEqual(await effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
});

test('BT04 exact replay observes both facts without another apply or checkpoint write', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  await runner.invoke(fixture.context, fixture.request);
  const prior = [await checkpoint.snapshot(), await effect.snapshot()];
  check(await runner.invoke(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 2, applyCalls: 0, elapsedMs: 0 } }));
  assert.deepEqual([await checkpoint.snapshot(), await effect.snapshot()], prior);
});

test('BT05 effect commit uncertainty invalidates absence and recovers by observing the original receipt', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  effect.failNext('ensure-receipt', 'after-commit');
  check(await runner.invoke(fixture.context, fixture.request), expectedResult(fixture, {
    status: 'unknown', reason: 'effect-outcome-unknown',
    progress: { confirmedEffect: null, checkpoint: 'unstarted', remainingEffects: null },
    usage: { portCalls: 3, applyCalls: 1, elapsedMs: 0 }, receipt: null,
  }));
  assert.deepEqual(await checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
  const resumed = new BoundedTechnicalTaskRunner(checkpoint, effect, fixture.config, () => 0);
  check(await resumed.invoke(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 3, applyCalls: 0, elapsedMs: 0 } }));
});

test('BT06 checkpoint commit uncertainty preserves independently confirmed effect evidence', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  checkpoint.failNext('record-completion', 'after-commit');
  check(await runner.invoke(fixture.context, fixture.request), expectedResult(fixture, {
    status: 'unknown', reason: 'checkpoint-outcome-unknown',
    progress: { confirmedEffect: 1, checkpoint: 'unknown', remainingEffects: 0 },
  }));
  assert.deepEqual(await checkpoint.snapshot(), { ...fixture.checkpoint, completion: fixture.receipt });
  const resumed = new BoundedTechnicalTaskRunner(checkpoint, effect, fixture.config, () => 0);
  check(await resumed.invoke(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 2, applyCalls: 0, elapsedMs: 0 } }));
});

test('BT07 zero port budget retains unknown facts and performs no operation', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  const request = clone(fixture.request); request.budget.maxPortCalls = 0;
  check(await runner.invoke(fixture.context, request), expectedResult(fixture, {
    status: 'recoverable', reason: 'budget-exhausted',
    progress: { confirmedEffect: null, checkpoint: 'unknown', remainingEffects: null },
    usage: { portCalls: 0, applyCalls: 0, elapsedMs: 0 }, receipt: null,
  }));
  assert.deepEqual(await checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await effect.snapshot(), fixture.effect);
});

test('BT08 zero apply budget observes absence without creating a receipt', async () => {
  const { fixture, checkpoint, effect, runner } = setup();
  const request = clone(fixture.request); request.budget.maxApplyCalls = 0;
  check(await runner.invoke(fixture.context, request), expectedResult(fixture, {
    status: 'recoverable', reason: 'budget-exhausted',
    progress: { confirmedEffect: 0, checkpoint: 'unstarted', remainingEffects: 1 },
    usage: { portCalls: 2, applyCalls: 0, elapsedMs: 0 }, receipt: null,
  }));
  assert.deepEqual(await checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await effect.snapshot(), fixture.effect);
});

test('BT09 new request and delivery identifiers never allocate new work or stored delivery history', async () => {
  const harness = setup(), { fixture, runner, checkpoint, effect } = harness;
  await runner.invoke(fixture.context, fixture.request);
  const saved = [await checkpoint.snapshot(), await effect.snapshot()];
  for (let index = 0; index < 32; index++) {
    const request = { ...fixture.request, requestId: `request-${index}`, deliveryId: `delivery-${index % 3}` };
    check(await runner.invoke(fixture.context, request), expectedResult(fixture,
      { requestId: request.requestId, deliveryId: request.deliveryId, usage: { portCalls: 2, applyCalls: 0, elapsedMs: 0 } }));
  }
  assert.deepEqual([await checkpoint.snapshot(), await effect.snapshot()], saved);
});

test('BT10 per-call budgets stop at exact known boundaries and resume within the original ceiling', async () => {
  for (const maxPortCalls of [1, 2, 3]) {
    const harness = setup(), { fixture, checkpoint, effect } = harness;
    const request = clone(fixture.request); request.budget.maxPortCalls = maxPortCalls;
    check(await harness.runner.invoke(fixture.context, request), interrupted(fixture,
      { portCalls: maxPortCalls, applyCalls: maxPortCalls === 3 ? 1 : 0,
        confirmedEffect: maxPortCalls === 1 ? null : maxPortCalls === 2 ? 0 : 1 }));
    assert.deepEqual(await checkpoint.snapshot(), fixture.checkpoint);
    assert.deepEqual(await effect.snapshot(), { ...fixture.effect, receipt: maxPortCalls === 3 ? fixture.receipt : null });
    const resumed = new BoundedTechnicalTaskRunner(checkpoint, effect, fixture.config, () => 0);
    check(await resumed.invoke(fixture.context, fixture.request), expectedResult(fixture,
      { usage: { portCalls: maxPortCalls === 3 ? 3 : 4, applyCalls: maxPortCalls === 3 ? 0 : 1, elapsedMs: 0 } }));
  }
});

test('BT11 insufficient immutable configured ceilings never escalate or spin automatically', async () => {
  for (const maxPortCalls of [1, 2]) {
    const base = taskFixture(), fixture = taskFixture({ limits: { ...base.config.limits, maxPortCalls } });
    const harness = setup(fixture), tracked = withPorts(harness);
    for (let index = 0; index < 3; index++) {
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { portCalls: maxPortCalls, confirmedEffect: maxPortCalls === 1 ? null : 0 }));
    }
    await Promise.resolve(); assert.equal(tracked.calls.length, maxPortCalls * 3);
    assert.deepEqual(await harness.effect.snapshot(), fixture.effect);
  }
});

test('BT12 zero apply budget may acknowledge an already observed receipt without reapplying', async () => {
  const harness = setup(), { fixture } = harness;
  await harness.effect.ensureReceipt(fixture.binding);
  const request = clone(fixture.request); request.budget.maxApplyCalls = 0;
  const tracked = withPorts(harness);
  check(await tracked.runner.invoke(fixture.context, request), expectedResult(fixture,
    { usage: { portCalls: 3, applyCalls: 0, elapsedMs: 0 } }));
  assert.deepEqual(tracked.calls, ['checkpoint.read', 'effect.observe', 'checkpoint.recordCompletion']);
});

test('BT13 observe-only reports empty intermediate and complete states without repairing either store', async () => {
  const harness = setup(), { fixture, runner, checkpoint, effect } = harness;
  check(await runner.observe(fixture.context, fixture.request), interrupted(fixture,
    { reason: 'work-not-started', confirmedEffect: 0, portCalls: 2 }));
  await effect.ensureReceipt(fixture.binding);
  const intermediate = [await checkpoint.snapshot(), await effect.snapshot()];
  check(await runner.observe(fixture.context, fixture.request), interrupted(fixture,
    { reason: 'checkpoint-pending', confirmedEffect: 1, portCalls: 2 }));
  assert.deepEqual([await checkpoint.snapshot(), await effect.snapshot()], intermediate);
  await checkpoint.recordCompletion(fixture.binding, fixture.receipt);
  const complete = [await checkpoint.snapshot(), await effect.snapshot()];
  check(await runner.observe(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 2, applyCalls: 0, elapsedMs: 0 } }));
  assert.deepEqual([await checkpoint.snapshot(), await effect.snapshot()], complete);
});

test('BT14 an undelivered task remains untouched until its one explicit invocation', async () => {
  const harness = setup(), { fixture } = harness, tracked = withPorts(harness);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(tracked.calls, []);
  assert.deepEqual(await harness.effect.snapshot(), fixture.effect);
  check(await tracked.runner.invoke(fixture.context, fixture.request), expectedResult(fixture));
  assert.equal(tracked.calls.length, 4);
});

test('BT15 known pre-write failures preserve facts and differ from uncertain commits', async () => {
  for (const destination of ['effect', 'checkpoint']) {
    const harness = setup(), { fixture } = harness;
    harness[destination].failNext(destination === 'effect' ? 'ensure-receipt' : 'record-completion', 'before-operation');
    check(await harness.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { reason: 'write-not-applied', confirmedEffect: destination === 'effect' ? 0 : 1,
        portCalls: destination === 'effect' ? 3 : 4, applyCalls: 1 }));
    assert.deepEqual(await harness.checkpoint.snapshot(), fixture.checkpoint);
    assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: destination === 'effect' ? null : fixture.receipt });
    check(await harness.runner.invoke(fixture.context, fixture.request), expectedResult(fixture,
      { usage: { portCalls: destination === 'effect' ? 4 : 3, applyCalls: destination === 'effect' ? 1 : 0, elapsedMs: 0 } }));
  }
});

test('BT16 unavailable read evidence never becomes absence or a checkpoint-derived receipt', async () => {
  for (const destination of ['checkpoint', 'effect']) {
    for (const completed of [false, true]) {
      const harness = setup(), { fixture } = harness;
      if (completed) await harness.runner.invoke(fixture.context, fixture.request);
      harness[destination].failNext(destination === 'checkpoint' ? 'read' : 'observe', 'before-operation');
      const tracked = withPorts(harness);
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { status: 'unknown', reason: `${destination}-unavailable`, confirmedEffect: null,
          checkpoint: destination === 'checkpoint' ? 'unknown' : completed ? 'completed' : 'unstarted',
          portCalls: destination === 'checkpoint' ? 1 : 2 }));
      assert.equal(tracked.calls.some(call => call.includes('ensure') || call.includes('recordCompletion')), false);
    }
  }
});

test('BT17 completed bookkeeping and an absent authoritative effect fail closed without recreation', async () => {
  const harness = setup(), { fixture } = harness;
  await harness.checkpoint.recordCompletion(fixture.binding, fixture.receipt);
  const tracked = withPorts(harness);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'inconsistent-stores', checkpoint: 'completed', confirmedEffect: 0, portCalls: 2 }));
  assert.deepEqual(tracked.calls, ['checkpoint.read', 'effect.observe']);
  assert.deepEqual(await harness.effect.snapshot(), fixture.effect);
});

test('BT18 elapsed equality before a port stops exactly at the configured boundary', async () => {
  for (const elapsed of [100, 101]) {
    const harness = setup(), { fixture } = harness; let calls = 0;
    const tracked = withPorts(harness, {}, () => calls++ === 0 ? 0 : elapsed);
    check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { checkpoint: 'unknown', portCalls: 0, elapsedMs: elapsed }));
    assert.deepEqual(tracked.calls, []);
  }
});

test('BT19 expiry after checkpoint observation preserves that fact and starts no effect operation', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'checkpoint.read': async binding => {
    const response = await harness.checkpoint.read(binding); now = 100; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture, { portCalls: 1, elapsedMs: 100 }));
  assert.deepEqual(tracked.calls, ['checkpoint.read']);
});

test('BT20 a bad post-apply clock preserves committed effect evidence and does not record completion', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.ensureReceipt': async binding => {
    const response = await harness.effect.ensureReceipt(binding); now = -1; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'clock-invalid', confirmedEffect: 1, portCalls: 3, applyCalls: 1, elapsedMs: null }));
  assert.equal(tracked.calls.length, 3);
  assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
  assert.deepEqual(await harness.checkpoint.snapshot(), fixture.checkpoint);
});

test('BT21 uncertain effect outcome retains precedence over a bad post-await clock', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.ensureReceipt': async binding => {
    await harness.effect.ensureReceipt(binding); now = -1; throw Error('private response loss');
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'unknown', reason: 'effect-outcome-unknown', portCalls: 3, applyCalls: 1, elapsedMs: null }));
  assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
  assert.equal(tracked.calls.length, 3);
});

test('BT22 bad clock after a confirmed completion preserves both facts but reports clock-invalid', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'checkpoint.recordCompletion': async (...args) => {
    const response = await harness.checkpoint.recordCompletion(...args); now = -1; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'clock-invalid', checkpoint: 'completed', confirmedEffect: 1,
      portCalls: 4, applyCalls: 1, elapsedMs: null }));
});

test('BT23 final successful completion keeps its meaning when its awaited operation settles late', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'checkpoint.recordCompletion': async (...args) => {
    const response = await harness.checkpoint.recordCompletion(...args); now = 101; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 4, applyCalls: 1, elapsedMs: 101 } }));
  assert.equal(tracked.calls.length, 4);
});

test('BT24 finished observe-only keeps its natural result when observation settles at expiry', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.observe': async binding => {
    const response = await harness.effect.observe(binding); now = 100; return response;
  } }, () => now);
  check(await tracked.runner.observe(fixture.context, fixture.request), interrupted(fixture,
    { reason: 'work-not-started', confirmedEffect: 0, portCalls: 2, elapsedMs: 100 }));
  assert.deepEqual(tracked.calls, ['checkpoint.read', 'effect.observe']);
});

test('BT25 rejected Promise clock values are refused synchronously without unhandled rejections', async () => {
  const harness = setup(), { fixture } = harness, unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    const tracked = withPorts(harness, {}, () => Promise.reject(Error('private async clock')));
    check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { status: 'needs-attention', reason: 'clock-invalid', checkpoint: 'unknown', portCalls: 0, elapsedMs: null }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []); assert.deepEqual(tracked.calls, []);
  } finally { process.off('unhandledRejection', listener); }
});

test('BT26 simultaneous absent observations still produce one atomic destination insertion', async () => {
  const harness = setup(), { fixture } = harness, bothObserved = deferred(), release = deferred();
  let observers = 0; const applications = [], checkpoints = [];
  const overrides = {
    'effect.observe': async binding => {
      const response = await harness.effect.observe(binding);
      assert.equal(response.status, 'absent');
      if (++observers === 2) bothObserved.resolve();
      await release.promise; return response;
    },
    'effect.ensureReceipt': async binding => {
      const response = await harness.effect.ensureReceipt(binding); applications.push(response.status); return response;
    },
    'checkpoint.recordCompletion': async (...args) => {
      const response = await harness.checkpoint.recordCompletion(...args); checkpoints.push(response.status); return response;
    },
  };
  const first = withPorts(harness, overrides), second = withPorts(harness, overrides);
  const a = first.runner.invoke(fixture.context, fixture.request), b = second.runner.invoke(fixture.context, fixture.request);
  await bothObserved.promise; release.resolve();
  check(await a, expectedResult(fixture)); check(await b, expectedResult(fixture));
  assert.deepEqual(applications.sort(), ['already-present', 'inserted']);
  assert.deepEqual(checkpoints.sort(), ['already-recorded', 'recorded']);
  assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
});

test('BT27 a late checkpoint acknowledgment cannot overwrite a different runner completed fact', async () => {
  const harness = setup(), { fixture } = harness, arrived = deferred(), release = deferred();
  const first = withPorts(harness, { 'checkpoint.recordCompletion': async (...args) => {
    arrived.resolve(); await release.promise; return harness.checkpoint.recordCompletion(...args);
  } });
  const pending = first.runner.invoke(fixture.context, fixture.request);
  await arrived.promise;
  const second = withPorts(harness);
  check(await second.runner.invoke(fixture.context, fixture.request), expectedResult(fixture,
    { usage: { portCalls: 3, applyCalls: 0, elapsedMs: 0 } }));
  release.resolve(); check(await pending, expectedResult(fixture));
  assert.deepEqual(await harness.checkpoint.snapshot(), { ...fixture.checkpoint, completion: fixture.receipt });
});

const stages = [
  { key: 'checkpoint.read', portCalls: 1, applyCalls: 0, checkpoint: 'unknown', confirmedEffect: null, component: 'checkpoint' },
  { key: 'effect.observe', portCalls: 2, applyCalls: 0, checkpoint: 'unstarted', confirmedEffect: null, component: 'effect' },
  { key: 'effect.ensureReceipt', portCalls: 3, applyCalls: 1, checkpoint: 'unstarted', confirmedEffect: 0, component: 'effect' },
  { key: 'checkpoint.recordCompletion', portCalls: 4, applyCalls: 1, checkpoint: 'unstarted', confirmedEffect: 1, component: 'checkpoint' },
];

function invalidated(stage) {
  return { ...stage, ...(stage.component === 'effect' ? { confirmedEffect: null } : { checkpoint: 'unknown' }) };
}

test('BT28 every rejected port reason maps exactly without discarding independent prior facts', async () => {
  for (const stage of stages) {
    for (const [reason, status, outputReason] of [
      ['binding-mismatch', 'needs-attention', 'binding-mismatch'],
      ['invalid-input', 'needs-attention', 'invalid-input'],
      ['capacity', 'recoverable', 'capacity'],
      ['invalid-state', 'needs-attention', 'invalid-port-evidence'],
    ]) {
      const harness = setup(), { fixture } = harness;
      const tracked = withPorts(harness, { [stage.key]: () => fail('rejected', reason) });
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { ...(reason === 'invalid-state' ? invalidated(stage) : stage), status, reason: outputReason }));
      assert.equal(tracked.calls.length, stage.portCalls);
    }
  }
});

test('BT29 unavailable evidence maps to the affected component and never claims an unknown write', async () => {
  for (const stage of stages) {
    const harness = setup(), { fixture } = harness;
    const tracked = withPorts(harness, { [stage.key]: () => fail('unavailable', 'storage-unavailable') });
    check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { ...invalidated(stage), status: 'unknown', reason: `${stage.component}-unavailable` }));
    assert.equal(tracked.calls.length, stage.portCalls);
  }
});

test('BT30 both mutating ports distinguish known not-written failure capacity and unknown commit', async () => {
  for (const stage of stages.slice(2)) {
    for (const [kind, reason, status, outputReason] of [
      ['not-written', 'storage-failure', 'recoverable', 'write-not-applied'],
      ['not-written', 'capacity', 'recoverable', 'capacity'],
      ['outcome-unknown', 'commit-unconfirmed', 'unknown', `${stage.component}-outcome-unknown`],
    ]) {
      const harness = setup(), { fixture } = harness;
      const tracked = withPorts(harness, { [stage.key]: () => fail(kind, reason) });
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { ...(kind === 'outcome-unknown' ? invalidated(stage) : stage), status, reason: outputReason }));
      assert.equal(tracked.calls.length, stage.portCalls);
    }
  }
});

test('BT31 unrecognized exceptions and impossible private failure combinations never imply no write', async () => {
  const exceptions = [
    () => { throw Error('private provider.example exception'); },
    () => fail('rejected', 'commit-unconfirmed'),
    () => fail('not-written', 'invalid-input'),
  ];
  for (const stage of stages) {
    for (const reject of exceptions) {
      const harness = setup(), { fixture } = harness;
      const tracked = withPorts(harness, { [stage.key]: reject });
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { ...invalidated(stage), status: 'unknown',
          reason: `${stage.component}-${stage.portCalls >= 3 ? 'outcome-unknown' : 'unavailable'}` }));
      assert.equal(tracked.calls.length, stage.portCalls);
    }
  }
  for (const stage of stages.slice(0, 2)) {
    for (const [kind, reason] of [['not-written', 'storage-failure'], ['outcome-unknown', 'commit-unconfirmed']]) {
      const harness = setup(), { fixture } = harness;
      const tracked = withPorts(harness, { [stage.key]: () => fail(kind, reason) });
      check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
        { ...invalidated(stage), status: 'unknown', reason: `${stage.component}-unavailable` }));
    }
  }
});

test('BT32 malformed mutating replies invalidate that component even when the state committed', async () => {
  for (const stage of stages.slice(2)) {
    const harness = setup(), { fixture } = harness;
    const [destination, method] = stage.key.split('.');
    const tracked = withPorts(harness, { [stage.key]: async (...args) => {
      const response = await harness[destination][method](...args);
      return { ...response, receipt: { ...response.receipt, effectSequence: 2 } };
    } });
    check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { ...invalidated(stage), status: 'needs-attention', reason: 'invalid-port-evidence' }));
    assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
    assert.deepEqual(await harness.checkpoint.snapshot(), { ...fixture.checkpoint,
      completion: destination === 'checkpoint' ? fixture.receipt : null });
    check(await harness.runner.invoke(fixture.context, fixture.request), expectedResult(fixture,
      { usage: { portCalls: destination === 'checkpoint' ? 2 : 3, applyCalls: 0, elapsedMs: 0 } }));
  }
});

test('BT33 terminal port failure keeps precedence when the subsequent clock is invalid', async () => {
  for (const [kind, reason, status, outputReason, lost] of [
    ['rejected', 'binding-mismatch', 'needs-attention', 'binding-mismatch', false],
    ['rejected', 'invalid-state', 'needs-attention', 'invalid-port-evidence', true],
    ['not-written', 'storage-failure', 'recoverable', 'write-not-applied', false],
    ['outcome-unknown', 'commit-unconfirmed', 'unknown', 'effect-outcome-unknown', true],
  ]) {
    const harness = setup(), { fixture } = harness; let now = 0;
    const tracked = withPorts(harness, { 'effect.ensureReceipt': () => { now = -1; return fail(kind, reason); } }, () => now);
    check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
      { status, reason: outputReason, confirmedEffect: lost ? null : 0,
        portCalls: 3, applyCalls: 1, elapsedMs: null }));
  }
});

test('BT34 malformed committed evidence outranks a bad post-await clock without false absence', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.ensureReceipt': async binding => {
    await harness.effect.ensureReceipt(binding); now = -1; return { status: 'inserted' };
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'invalid-port-evidence', portCalls: 3, applyCalls: 1, elapsedMs: null }));
  assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
});

test('BT35 a late known-not-written outcome is not downgraded to budget exhaustion', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.ensureReceipt': () => {
    now = 101; return fail('not-written', 'storage-failure');
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { reason: 'write-not-applied', confirmedEffect: 0, portCalls: 3, applyCalls: 1, elapsedMs: 101 }));
});

test('BT36 checkpoint-only observation under a short budget never returns its copied receipt', async () => {
  const harness = setup(), { fixture } = harness;
  await harness.runner.invoke(fixture.context, fixture.request);
  const request = clone(fixture.request); request.budget.maxPortCalls = 1;
  check(await harness.runner.invoke(fixture.context, request), interrupted(fixture,
    { checkpoint: 'completed', portCalls: 1 }));
});

test('BT37 a valid backward clock reading fails before the next port without erasing observed facts', async () => {
  const harness = setup(), { fixture } = harness; let now = 10;
  const tracked = withPorts(harness, { 'checkpoint.read': async binding => {
    const response = await harness.checkpoint.read(binding); now = 5; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'clock-invalid', portCalls: 1, elapsedMs: null }));
  assert.deepEqual(tracked.calls, ['checkpoint.read']);
});

test('BT38 hostile thrown clock values are sanitized without reflective access', async () => {
  const harness = setup(), { fixture } = harness; let traps = 0;
  const hostile = new Proxy({}, {
    get() { traps++; throw Error('private getter'); },
    getPrototypeOf() { traps++; throw Error('private prototype'); },
    ownKeys() { traps++; throw Error('private keys'); },
  });
  const tracked = withPorts(harness, {}, () => { throw hostile; });
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'clock-invalid', checkpoint: 'unknown', portCalls: 0, elapsedMs: null }));
  assert.equal(traps, 0); assert.deepEqual(tracked.calls, []);
});

test('BT39 elapsed expiry after effect commit preserves the receipt and defers checkpoint work', async () => {
  const harness = setup(), { fixture } = harness; let now = 0;
  const tracked = withPorts(harness, { 'effect.ensureReceipt': async binding => {
    const response = await harness.effect.ensureReceipt(binding); now = 100; return response;
  } }, () => now);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { confirmedEffect: 1, portCalls: 3, applyCalls: 1, elapsedMs: 100 }));
  assert.deepEqual(await harness.checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await harness.effect.snapshot(), { ...fixture.effect, receipt: fixture.receipt });
});

test('BT40 an already-handled poisoned clock Promise fails safely without mutating caller properties', async () => {
  const harness = setup(), { fixture } = harness;
  const poisoned = Promise.reject(Error('private clock rejection'));
  // Handle the rejection before poisoning; this does not claim universal cleanup of hostile Promises.
  const handled = poisoned.then(undefined, () => undefined);
  const getter = () => { throw Error('private poisoned constructor'); };
  Object.defineProperty(poisoned, 'constructor', { get: getter, configurable: false, enumerable: false });
  const descriptor = Object.getOwnPropertyDescriptor(poisoned, 'constructor');
  const tracked = withPorts(harness, {}, () => poisoned);
  check(await tracked.runner.invoke(fixture.context, fixture.request), interrupted(fixture,
    { status: 'needs-attention', reason: 'clock-invalid', checkpoint: 'unknown', portCalls: 0, elapsedMs: null }));
  await handled;
  assert.deepEqual(tracked.calls, []);
  assert.deepEqual(Object.getOwnPropertyDescriptor(poisoned, 'constructor'), descriptor);
  assert.deepEqual(await harness.checkpoint.snapshot(), fixture.checkpoint);
  assert.deepEqual(await harness.effect.snapshot(), fixture.effect);
});
