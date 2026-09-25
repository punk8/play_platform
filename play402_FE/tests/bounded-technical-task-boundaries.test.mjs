import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';

// Keep the private error brand and all tested classes in one TypeScript loader graph.
const require = createRequire(import.meta.url);
const { createTechnicalTaskBinding, MemoryTechnicalTaskCheckpointStore,
  MemoryTechnicalTaskEffectStore, BoundedTechnicalTaskRunner } = require('../src/server/bounded-technical-task/index.ts');
const { failureInfo } = require('../src/server/bounded-technical-task/errors.ts');

const copy = value => JSON.parse(JSON.stringify(value));
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const byteLength = value => Buffer.byteLength(canonical(value), 'utf8');
function configuration() {
  return { realmId: 'sa05-boundaries-v1',
    scope: { mode: 'local-mock', schemaVersion: 1, environmentId: 'local-test',
      scenarioId: 'technical-task-boundaries', scenarioRevision: 3 },
    callerId: 'fixture-runner', taskKind: 'record-fixture-receipt-v1',
    fixture: { fixtureId: 'fixture-one', content: 'abc' },
    limits: { maxPortCalls: 4, maxApplyCalls: 1, maxElapsedMs: 1000,
      maxInputBytes: 16384, maxStateBytes: 65536 } };
}
function independentBinding(config) {
  const fixtureDigest = sha(config.fixture.content);
  const intent = { realmId: config.realmId, scope: config.scope, taskKind: config.taskKind,
    fixtureId: config.fixture.fixtureId, fixtureDigest };
  const intentDigest = sha(`play402-technical-task-intent-v1:${canonical(intent)}`);
  return { config: JSON.parse(canonical(config)), digest: sha(`play402-technical-task-config-v1:${canonical(config)}`),
    workId: `task-${intentDigest}`, intentDigest, fixtureDigest };
}
function receiptFor(binding) {
  return { schemaVersion: 1, executionKind: 'simulated-task-receipt', workId: binding.workId,
    intentDigest: binding.intentDigest, fixtureId: binding.config.fixture.fixtureId,
    fixtureDigest: binding.fixtureDigest, effectSequence: 1 };
}
function stateFor(binding, component, present = false) {
  return { schemaVersion: 1, bindingDigest: binding.digest, workId: binding.workId,
    [component === 'checkpoint' ? 'completion' : 'receipt']: present ? receiptFor(binding) : null };
}
function contextFor(config) {
  return { kind: 'local-task-test-context', realmId: config.realmId, scope: copy(config.scope),
    callerId: config.callerId, capability: config.taskKind };
}
function requestFor(config) {
  return { requestId: 'request-one', deliveryId: 'delivery-one', workId: independentBinding(config).workId,
    budget: { maxPortCalls: config.limits.maxPortCalls, maxApplyCalls: 1,
      maxElapsedMs: config.limits.maxElapsedMs } };
}
function fixture(config = configuration()) {
  const binding = independentBinding(config), calls = [];
  const checkpoint = new MemoryTechnicalTaskCheckpointStore(config), effect = new MemoryTechnicalTaskEffectStore(config);
  const checkpointPort = {
    read(value) { calls.push('checkpoint.read'); return checkpoint.read(value); },
    recordCompletion(value, receipt) { calls.push('checkpoint.record'); return checkpoint.recordCompletion(value, receipt); },
  };
  const effectPort = {
    observe(value) { calls.push('effect.observe'); return effect.observe(value); },
    ensureReceipt(value) { calls.push('effect.ensure'); return effect.ensureReceipt(value); },
  };
  let clockCalls = 0;
  const clock = () => { clockCalls++; return 100; };
  return { config, binding, calls, checkpoint, effect, checkpointPort, effectPort, clock,
    runner: new BoundedTechnicalTaskRunner(checkpointPort, effectPort, config, clock),
    context: contextFor(config), request: requestFor(config), clockCalls: () => clockCalls };
}
function deeplyFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) deeplyFrozen(child);
}
function resultIs(result, status, reason) {
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-bounded-task');
  assert.equal(result.status, status); assert.equal(result.reason, reason);
  assert.deepEqual(Object.keys(result).sort(), ['deliveryId', 'executionKind', 'progress', 'reason', 'receipt',
    'requestId', 'schemaVersion', 'status', 'usage', 'workId'].sort());
  assert.doesNotMatch(JSON.stringify(result), /private-test-diagnostic|sensitive-configuration/);
  deeplyFrozen(result);
  return result;
}
function rejectedInput(h, result) {
  assert.equal(result.status, 'needs-attention');
  assert.ok(['invalid-input', 'context-rejected', 'binding-mismatch'].includes(result.reason));
  for (const key of ['requestId', 'deliveryId', 'workId', 'receipt']) assert.equal(result[key], null);
  assert.deepEqual(result.progress, { confirmedEffect: null, checkpoint: 'unknown', remainingEffects: null });
  assert.deepEqual(result.usage, { portCalls: 0, applyCalls: 0, elapsedMs: null });
  assert.equal(h.calls.length, 0); assert.equal(h.clockCalls(), 0);
  deeplyFrozen(result);
}
function safeError(error) {
  assert.ok(error instanceof Error);
  assert.doesNotMatch(error.message, /private-test-diagnostic|sensitive-configuration/);
  return true;
}
function portFailure(kind, reason) {
  return error => { safeError(error); assert.deepEqual(failureInfo(error), { kind, reason }); return true; };
}

test('BTB01 binding and receipt identity use independent canonical bytes and a known SHA-256 vector', async () => {
  const h = fixture();
  assert.equal(h.binding.fixtureDigest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual(createTechnicalTaskBinding(h.config), h.binding);
  const result = resultIs(await h.runner.invoke(h.context, h.request), 'completed', 'receipt-and-checkpoint-confirmed');
  assert.deepEqual(result.receipt, receiptFor(h.binding));
  assert.deepEqual(h.effect.snapshot(), stateFor(h.binding, 'effect', true));
  assert.deepEqual(h.checkpoint.snapshot(), stateFor(h.binding, 'checkpoint', true));
});

test('BTB02 both stores reject complete configuration drift even when a forged digest or stable work key is reused', async () => {
  const h = fixture(), checkpoint = h.checkpoint.snapshot(), effect = h.effect.snapshot();
  const changes = [config => { config.realmId += '-other'; }, config => { config.callerId += '-other'; },
    config => { config.scope.environmentId += '-other'; }, config => { config.scope.scenarioId += '-other'; },
    config => { config.scope.scenarioRevision++; }, config => { config.fixture.fixtureId += '-other'; },
    config => { config.fixture.content += '\n'; }, config => { config.limits.maxPortCalls--; },
    config => { config.limits.maxElapsedMs--; }, config => { config.limits.maxInputBytes--; },
    config => { config.limits.maxStateBytes--; }];
  for (const change of changes) {
    const config = copy(h.config); change(config);
    const changed = independentBinding(config);
    assert.notEqual(changed.digest, h.binding.digest);
    for (const candidate of [changed, { ...changed, digest: h.binding.digest }]) {
      await assert.rejects(h.checkpoint.read(candidate), safeError);
      await assert.rejects(h.effect.observe(candidate), safeError);
      await assert.rejects(h.effect.ensureReceipt(candidate), safeError);
      await assert.rejects(h.checkpoint.recordCompletion(candidate, receiptFor(h.binding)), safeError);
    }
  }
  for (const field of ['digest', 'workId', 'intentDigest', 'fixtureDigest']) {
    const binding = copy(h.binding); binding[field] = `wrong-${binding[field]}`;
    await assert.rejects(h.effect.ensureReceipt(binding), safeError);
  }
  const reduced = copy(h.config); reduced.limits.maxPortCalls = 2;
  assert.equal(independentBinding(reduced).workId, h.binding.workId);
  assert.deepEqual(h.checkpoint.snapshot(), checkpoint); assert.deepEqual(h.effect.snapshot(), effect);
});

test('BTB03 wrong trusted context or work identity is rejected before clock and port access with null identifiers', async () => {
  const changes = [
    (context) => { context.callerId = 'other'; }, context => { context.realmId = 'other'; },
    context => { context.scope.environmentId = 'other'; }, context => { context.scope.scenarioId = 'other'; },
    context => { context.scope.scenarioRevision++; }, context => { context.capability = 'other'; },
    context => { context.kind = 'public-login'; }, (context, request) => { request.workId = 'task-other'; },
    (context, request) => { request.callerId = context.callerId; },
    (context, request) => { request.fixture = { content: 'ignored' }; },
  ];
  for (const method of ['invoke', 'observe']) for (const change of changes) {
    const h = fixture(); change(h.context, h.request);
    rejectedInput(h, await h.runner[method](h.context, h.request));
  }
});

test('BTB04 explicit configuration and fixture representation limits reject invalid values without defaults', () => {
  const changes = [config => { config.extra = true; }, config => { delete config.callerId; },
    config => { config.realmId = ''; }, config => { config.callerId = ' padded'; },
    config => { config.fixture.fixtureId = 'x'.repeat(129); }, config => { config.scope.mode = 'testnet'; },
    config => { config.scope.scenarioRevision = Number.MAX_SAFE_INTEGER + 1; },
    config => { config.scope.extra = true; }, config => { config.taskKind = 'business-task'; },
    ...['', 'x'.repeat(4097), 'x'.repeat(4096) + '\n', 'x'.repeat(4096) + '\r',
      '\r', '\t', '\u007f', '\u00e9', 'x\r', 'x\r\n', 'x\u2028', 'x\u2029']
      .map(content => config => { config.fixture.content = content; }),
  ];
  for (const [field, values] of Object.entries({ maxPortCalls: [0, 5, 1.5], maxApplyCalls: [0, 2],
    maxElapsedMs: [0, 60001], maxInputBytes: [0, 16385], maxStateBytes: [0, 65537] })) {
    for (const value of [...values, NaN, Infinity, '1']) changes.push(config => { config.limits[field] = value; });
  }
  for (const change of changes) {
    const config = configuration(); change(config);
    assert.throws(() => createTechnicalTaskBinding(config), safeError);
    assert.throws(() => new MemoryTechnicalTaskCheckpointStore(config), safeError);
    assert.throws(() => new MemoryTechnicalTaskEffectStore(config), safeError);
  }
  for (const content of ['x'.repeat(4096), '\n'.repeat(4096)]) {
    const config = configuration(); config.fixture.content = content;
    assert.equal(Buffer.byteLength(content, 'utf8'), 4096);
    assert.deepEqual(createTechnicalTaskBinding(config), independentBinding(config));
  }
});

test('BTB05 each constructor measures its own complete initial canonical state at the exact byte cap', () => {
  for (const [component, Store] of [['checkpoint', MemoryTechnicalTaskCheckpointStore], ['effect', MemoryTechnicalTaskEffectStore]]) {
    const config = configuration();
    const cap = byteLength(stateFor(independentBinding(config), component));
    config.limits.maxStateBytes = cap;
    const binding = independentBinding(config), store = new Store(config);
    assert.equal(byteLength(store.snapshot()), cap);
    assert.deepEqual(store.snapshot(), stateFor(binding, component));
    const short = copy(config); short.limits.maxStateBytes--;
    assert.throws(() => new Store(short), safeError);
  }
});

test('BTB06 complete receipt states fit exactly and one-byte-short writes preserve the initial state', async () => {
  for (const [component, Store] of [['checkpoint', MemoryTechnicalTaskCheckpointStore], ['effect', MemoryTechnicalTaskEffectStore]]) {
    const base = configuration(), cap = byteLength(stateFor(independentBinding(base), component, true));
    for (const remaining of [0, -1]) {
      const config = copy(base); config.limits.maxStateBytes = cap + remaining;
      const binding = independentBinding(config), store = new Store(config), before = store.snapshot();
      const apply = () => component === 'effect' ? store.ensureReceipt(binding)
        : store.recordCompletion(binding, receiptFor(binding));
      if (remaining === 0) {
        const result = await apply();
        assert.equal(result.status, component === 'effect' ? 'inserted' : 'recorded');
        assert.equal(byteLength(store.snapshot()), cap);
        assert.deepEqual(store.snapshot(), stateFor(binding, component, true));
      } else {
        await assert.rejects(apply(), safeError);
        assert.deepEqual(store.snapshot(), before);
      }
    }
  }
});

test('BTB07 the full context-request wrapper is byte-counted once and its result has a separate budget', async () => {
  const config = configuration();
  const cap = byteLength({ context: contextFor(config), request: requestFor(config) });
  config.limits.maxInputBytes = cap;
  const h = fixture(config);
  assert.equal(byteLength({ context: h.context, request: h.request }), cap);
  const result = resultIs(await h.runner.invoke(h.context, h.request), 'completed', 'receipt-and-checkpoint-confirmed');
  assert.ok(byteLength(result) > cap, 'A valid response is not charged to the caller input allowance.');
  const short = copy(config); short.limits.maxInputBytes--;
  const rejected = fixture(short);
  rejectedInput(rejected, await rejected.runner.invoke(rejected.context, rejected.request));
});

test('BTB08 port and runner replies do not consume the independent small stored-state allowance', async () => {
  const config = configuration(), binding = independentBinding(config);
  config.limits.maxStateBytes = Math.max(byteLength(stateFor(binding, 'checkpoint')), byteLength(stateFor(binding, 'effect')));
  const h = fixture(config), before = [h.checkpoint.snapshot(), h.effect.snapshot()];
  const result = resultIs(await h.runner.observe(h.context, h.request), 'recoverable', 'work-not-started');
  assert.ok(byteLength(result) > config.limits.maxStateBytes);
  assert.deepEqual([h.checkpoint.snapshot(), h.effect.snapshot()], before);
});

test('BTB09 accessors symbols cycles nonordinary values and hostile proxies never reach trusted ports', async () => {
  let getterCalls = 0;
  const accessor = () => { getterCalls++; throw Error('private-test-diagnostic'); };
  const factories = [
    () => null, () => [], () => new Date(0), () => new Map(), () => () => null, () => Promise.resolve(null),
    value => { Object.defineProperty(value, 'requestId', { get: accessor, enumerable: true }); return value; },
    value => { Object.defineProperty(value.budget, 'maxPortCalls', { get: accessor, enumerable: true }); return value; },
    value => { value[Symbol('private')] = true; return value; },
    value => { value.extra = value; return value; },
    value => { value.budget = Array(129).fill(1); return value; },
    value => { value.requestId = 'x'.repeat(16385); return value; },
    value => { for (let index = 0; index < 12; index++) value = { nested: value }; return value; },
    value => new Proxy(value, { getPrototypeOf() { throw Error('private-test-diagnostic'); } }),
    value => new Proxy(value, { ownKeys() { throw Error('private-test-diagnostic'); } }),
    value => new Proxy(value, { getOwnPropertyDescriptor() { throw Error('private-test-diagnostic'); } }),
    value => { const result = Proxy.revocable(value, {}); result.revoke(); return result.proxy; },
  ];
  for (const make of factories) {
    const h = fixture();
    rejectedInput(h, await h.runner.invoke(h.context, make(copy(h.request))));
  }
  const h = fixture(); Object.defineProperty(h.context, 'callerId', { get: accessor, enumerable: true });
  rejectedInput(h, await h.runner.observe(h.context, h.request));
  assert.equal(getterCalls, 0);
});

test('BTB10 arbitrary thrown proxy diagnostics are never inspected and cannot become proof of no write', async () => {
  for (const stage of ['checkpoint-read', 'effect-observe', 'effect-ensure', 'checkpoint-record']) {
    const h = fixture(); let reflected = 0;
    const thrown = new Proxy({}, {
      get() { reflected++; throw Error('private-test-diagnostic'); },
      getPrototypeOf() { reflected++; throw Error('private-test-diagnostic'); },
      ownKeys() { reflected++; throw Error('private-test-diagnostic'); },
      getOwnPropertyDescriptor() { reflected++; throw Error('private-test-diagnostic'); },
    });
    const checkpoint = { ...h.checkpointPort }, effect = { ...h.effectPort };
    const reject = async () => { throw thrown; };
    if (stage === 'checkpoint-read') checkpoint.read = reject;
    if (stage === 'effect-observe') effect.observe = reject;
    if (stage === 'effect-ensure') effect.ensureReceipt = reject;
    if (stage === 'checkpoint-record') checkpoint.recordCompletion = reject;
    const runner = new BoundedTechnicalTaskRunner(checkpoint, effect, h.config, h.clock);
    const reasons = { 'checkpoint-read': 'checkpoint-unavailable', 'effect-observe': 'effect-unavailable',
      'effect-ensure': 'effect-outcome-unknown', 'checkpoint-record': 'checkpoint-outcome-unknown' };
    const result = resultIs(await runner.invoke(h.context, h.request), 'unknown', reasons[stage]);
    assert.equal(reflected, 0);
    if (stage === 'effect-ensure') assert.deepEqual(result.progress, { confirmedEffect: null, checkpoint: 'unstarted', remainingEffects: null });
    if (stage === 'checkpoint-record') {
      assert.deepEqual(result.progress, { confirmedEffect: 1, checkpoint: 'unknown', remainingEffects: 0 });
      assert.deepEqual(result.receipt, receiptFor(h.binding));
    }
  }
  await new Promise(resolve => setImmediate(resolve));
});

test('BTB11 malformed effect evidence never borrows a completed checkpoint receipt as independent proof', async () => {
  const changes = [value => { value.bindingDigest = 'b'.repeat(64); }, value => { value.workId = 'task-other'; },
    value => { value.status = 'success'; }, value => { value.extra = true; }, value => { delete value.receipt; },
    ...[0, 2, '1', Number.MAX_SAFE_INTEGER + 1].map(revision => value => { value.observationRevision = revision; }),
    ...Object.entries({ schemaVersion: 2, executionKind: 'business-receipt', workId: 'task-other',
      intentDigest: 'b'.repeat(64), fixtureId: 'other', fixtureDigest: 'b'.repeat(64), effectSequence: 2,
      extra: true }).map(([key, field]) => value => { value.receipt[key] = field; }),
  ];
  for (const change of changes) {
    const h = fixture(); await h.checkpoint.recordCompletion(h.binding, receiptFor(h.binding));
    const evidence = { status: 'present', observationRevision: 1, bindingDigest: h.binding.digest,
      workId: h.binding.workId, receipt: receiptFor(h.binding) }; change(evidence);
    const effect = { ...h.effectPort, async observe() { return evidence; } };
    const runner = new BoundedTechnicalTaskRunner(h.checkpointPort, effect, h.config, h.clock);
    const result = resultIs(await runner.invoke(h.context, h.request), 'needs-attention', 'invalid-port-evidence');
    assert.deepEqual(result.progress, { confirmedEffect: null, checkpoint: 'completed', remainingEffects: null });
    assert.equal(result.receipt, null);
    assert.equal(h.calls.some(call => call === 'effect.ensure' || call === 'checkpoint.record'), false);
    assert.deepEqual(h.effect.snapshot(), stateFor(h.binding, 'effect'));
  }
});

test('BTB12 malformed mutation acknowledgments invalidate only uncertain evidence and do not roll back real assignments', async () => {
  for (const component of ['effect', 'checkpoint']) {
    const h = fixture(), checkpoint = { ...h.checkpointPort }, effect = { ...h.effectPort };
    if (component === 'effect') effect.ensureReceipt = async binding => {
      const value = copy(await h.effect.ensureReceipt(binding)); value.receipt.fixtureDigest = 'f'.repeat(64); return value;
    };
    else checkpoint.recordCompletion = async (binding, receipt) => {
      const value = copy(await h.checkpoint.recordCompletion(binding, receipt)); value.extra = true; return value;
    };
    const runner = new BoundedTechnicalTaskRunner(checkpoint, effect, h.config, h.clock);
    const result = resultIs(await runner.invoke(h.context, h.request), 'needs-attention', 'invalid-port-evidence');
    assert.deepEqual(h.effect.snapshot(), stateFor(h.binding, 'effect', true));
    if (component === 'effect') {
      assert.deepEqual(result.progress, { confirmedEffect: null, checkpoint: 'unstarted', remainingEffects: null });
      assert.equal(result.receipt, null);
    } else {
      assert.deepEqual(result.progress, { confirmedEffect: 1, checkpoint: 'unknown', remainingEffects: 0 });
      assert.deepEqual(result.receipt, receiptFor(h.binding));
    }
    resultIs(await h.runner.invoke(h.context, h.request), 'completed', 'receipt-and-checkpoint-confirmed');
    assert.deepEqual(h.effect.snapshot(), stateFor(h.binding, 'effect', true));
  }
});

test('BTB13 over-budget accessor and deep port replies fail closed without exposing their contents', async () => {
  let getterCalls = 0;
  for (const mutate of [value => { value.extra = 'x'.repeat(16385); },
    value => { value.extra = Array(129).fill(null); },
    value => { let extra = {}; for (let index = 0; index < 10; index++) extra = { child: extra }; value.extra = extra; },
    value => { Object.defineProperty(value, 'receipt', { enumerable: true, get() { getterCalls++; throw Error('private-test-diagnostic'); } }); },
    value => { value[Symbol('private')] = true; }, value => { value.extra = value; }]) {
    const h = fixture(), evidence = { status: 'present', observationRevision: 1,
      bindingDigest: h.binding.digest, workId: h.binding.workId, receipt: receiptFor(h.binding) };
    mutate(evidence);
    const runner = new BoundedTechnicalTaskRunner(h.checkpointPort,
      { ...h.effectPort, async observe() { return evidence; } }, h.config, h.clock);
    const result = resultIs(await runner.invoke(h.context, h.request), 'needs-attention', 'invalid-port-evidence');
    assert.equal(result.receipt, null); assert.equal(result.progress.confirmedEffect, null);
  }
  assert.equal(getterCalls, 0);
});

test('BTB14 configuration bindings requests and receipt arguments are detached before asynchronous continuation', async () => {
  const configured = configuration(), bound = createTechnicalTaskBinding(configured), original = copy(bound);
  configured.fixture.content = 'changed'; configured.scope.scenarioRevision++;
  assert.deepEqual(bound, original); deeplyFrozen(bound);
  const h = fixture(), savedBinding = copy(h.binding), savedRequest = copy(h.request);
  let entered, release;
  const arrived = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const checkpoint = { ...h.checkpointPort, async read(binding) {
    entered(); await gate; return h.checkpoint.read(binding);
  } };
  const runner = new BoundedTechnicalTaskRunner(checkpoint, h.effectPort, h.config, h.clock);
  const pending = runner.invoke(h.context, h.request);
  try {
    await Promise.race([arrived, pending.then(() => { throw Error('The call did not reach the controlled read.'); })]);
    h.context.callerId = 'other'; h.context.scope.scenarioRevision++;
    h.request.requestId = 'changed'; h.request.workId = 'task-other'; h.request.budget.maxPortCalls = 0;
    h.config.fixture.content = 'changed'; h.config.limits.maxStateBytes = 1;
    release();
    const result = resultIs(await pending, 'completed', 'receipt-and-checkpoint-confirmed');
    assert.equal(result.requestId, savedRequest.requestId); assert.equal(result.workId, savedRequest.workId);
    assert.deepEqual(h.effect.snapshot(), stateFor(savedBinding, 'effect', true));
  } finally { release(); }

  const config = configuration(), binding = independentBinding(config), receipt = receiptFor(binding);
  const store = new MemoryTechnicalTaskCheckpointStore(config), expected = stateFor(binding, 'checkpoint', true);
  const writing = store.recordCompletion(binding, receipt);
  receipt.fixtureDigest = 'f'.repeat(64); binding.config.fixture.content = 'changed';
  await writing;
  assert.deepEqual(store.snapshot(), expected);
});

test('BTB15 retained port response objects cannot change classified progress or the receipt sent to completion', async () => {
  const h = fixture(), retained = [];
  const keep = value => { const detached = copy(value); retained.push(detached); return detached; };
  const checkpoint = {
    async read(binding) { return keep(await h.checkpoint.read(binding)); },
    async recordCompletion(binding, receipt) { return keep(await h.checkpoint.recordCompletion(binding, receipt)); },
  };
  const effect = {
    async observe(binding) { return keep(await h.effect.observe(binding)); },
    async ensureReceipt(binding) { return keep(await h.effect.ensureReceipt(binding)); },
  };
  const clock = () => {
    for (const value of retained) {
      value.status = 'foreign'; value.workId = 'task-other';
      if (value.receipt) value.receipt.fixtureDigest = 'f'.repeat(64);
    }
    return 100;
  };
  const result = resultIs(await new BoundedTechnicalTaskRunner(checkpoint, effect, h.config, clock)
    .invoke(h.context, h.request), 'completed', 'receipt-and-checkpoint-confirmed');
  assert.deepEqual(result.receipt, receiptFor(h.binding));
  assert.deepEqual(h.checkpoint.snapshot(), stateFor(h.binding, 'checkpoint', true));
});

test('BTB16 pending faults cannot be replaced and survive unrelated calls and rejected binding or arguments', async () => {
  const h = fixture(); h.effect.failNext('ensure-receipt', 'before-operation');
  for (const args of [['ensure-receipt', 'before-operation'], ['observe', 'before-operation'], ['invalid', 'invalid']]) {
    assert.throws(() => h.effect.failNext(...args), safeError);
  }
  assert.equal((await h.effect.observe(h.binding)).status, 'absent');
  const foreign = copy(h.binding); foreign.config.callerId = 'other';
  await assert.rejects(h.effect.ensureReceipt(foreign), safeError);
  h.effect.snapshot();
  await assert.rejects(h.effect.ensureReceipt(h.binding), portFailure('not-written', 'storage-failure'));
  assert.deepEqual(h.effect.snapshot(), stateFor(h.binding, 'effect'));
  assert.equal((await h.effect.ensureReceipt(h.binding)).status, 'inserted');

  h.checkpoint.failNext('record-completion', 'before-operation');
  const badReceipt = receiptFor(h.binding); badReceipt.fixtureDigest = 'f'.repeat(64);
  await assert.rejects(h.checkpoint.recordCompletion(h.binding, badReceipt), safeError);
  assert.equal((await h.checkpoint.read(h.binding)).status, 'empty');
  await assert.rejects(h.checkpoint.recordCompletion(h.binding, receiptFor(h.binding)), portFailure('not-written', 'storage-failure'));
  assert.equal((await h.checkpoint.recordCompletion(h.binding, receiptFor(h.binding))).status, 'recorded');
  for (const args of [['read', 'after-commit'], ['observe', 'before-operation'], ['record-completion', 'invalid']]) {
    assert.throws(() => h.checkpoint.failNext(...args), safeError);
  }
});

test('BTB17 after-commit faults distinguish a real assignment from an exact no-write replay and are one-shot', async () => {
  for (const [component, Store, operation] of [
    ['effect', MemoryTechnicalTaskEffectStore, 'ensure-receipt'],
    ['checkpoint', MemoryTechnicalTaskCheckpointStore, 'record-completion'],
  ]) {
    const config = configuration(), binding = independentBinding(config), store = new Store(config);
    const apply = () => component === 'effect' ? store.ensureReceipt(binding)
      : store.recordCompletion(binding, receiptFor(binding));
    store.failNext(operation, 'after-commit');
    await assert.rejects(apply(), portFailure('outcome-unknown', 'commit-unconfirmed'));
    const saved = store.snapshot(); assert.deepEqual(saved, stateFor(binding, component, true));
    store.failNext(operation, 'after-commit');
    await assert.rejects(apply(), portFailure('unavailable', 'storage-unavailable'));
    assert.deepEqual(store.snapshot(), saved);
    assert.equal((await apply()).status, component === 'effect' ? 'already-present' : 'already-recorded');
    assert.deepEqual(store.snapshot(), saved);
  }
});

test('BTB18 a matched fault is consumed on a later capacity failure without claiming that a commit occurred', async () => {
  for (const [component, Store, operation] of [
    ['effect', MemoryTechnicalTaskEffectStore, 'ensure-receipt'],
    ['checkpoint', MemoryTechnicalTaskCheckpointStore, 'record-completion'],
  ]) {
    const config = configuration(); config.limits.maxStateBytes = byteLength(stateFor(independentBinding(config), component, true)) - 1;
    const binding = independentBinding(config), store = new Store(config), before = store.snapshot();
    store.failNext(operation, 'after-commit');
    const apply = () => component === 'effect' ? store.ensureReceipt(binding)
      : store.recordCompletion(binding, receiptFor(binding));
    await assert.rejects(apply(), portFailure('not-written', 'capacity'));
    assert.deepEqual(store.snapshot(), before);
    assert.doesNotThrow(() => store.failNext(operation, 'after-commit'));
  }
});

test('BTB19 completion accepts only the independently expected exact receipt and never leaks mutable snapshots', async () => {
  const h = fixture(), before = h.checkpoint.snapshot();
  deeplyFrozen(before);
  for (const [field, value] of Object.entries({ schemaVersion: 2, executionKind: 'other', workId: 'task-other',
    intentDigest: 'f'.repeat(64), fixtureId: 'other', fixtureDigest: 'f'.repeat(64), effectSequence: 0, extra: true })) {
    const receipt = receiptFor(h.binding); receipt[field] = value;
    await assert.rejects(h.checkpoint.recordCompletion(h.binding, receipt), safeError);
    assert.deepEqual(h.checkpoint.snapshot(), before);
  }
  const receipt = receiptFor(h.binding); delete receipt.fixtureId;
  await assert.rejects(h.checkpoint.recordCompletion(h.binding, receipt), safeError);
  await h.checkpoint.recordCompletion(h.binding, receiptFor(h.binding));
  const saved = h.checkpoint.snapshot(); deeplyFrozen(saved);
  assert.throws(() => { saved.completion.fixtureDigest = 'f'.repeat(64); }, TypeError);
  assert.equal(before.completion, null);
  assert.deepEqual(h.checkpoint.snapshot(), stateFor(h.binding, 'checkpoint', true));
});

test('BTB20 many explicit deliveries retain exactly one immutable cell per store with no delivery history', async () => {
  const h = fixture();
  resultIs(await h.runner.invoke(h.context, h.request), 'completed', 'receipt-and-checkpoint-confirmed');
  const effect = canonical(h.effect.snapshot()), checkpoint = canonical(h.checkpoint.snapshot());
  for (let index = 0; index < 64; index++) {
    const request = { ...h.request, requestId: `request-${index}`, deliveryId: `delivery-${index % 3}` };
    const result = resultIs(await h.runner.invoke(h.context, request), 'completed', 'receipt-and-checkpoint-confirmed');
    assert.equal(result.usage.portCalls, 2); assert.equal(result.usage.applyCalls, 0);
    assert.equal(canonical(h.effect.snapshot()), effect); assert.equal(canonical(h.checkpoint.snapshot()), checkpoint);
  }
});
