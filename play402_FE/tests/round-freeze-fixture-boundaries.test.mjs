import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { participationHarness, participationInitialization, participationScope, submitCommand, approveCommand, executeCommand } from './participation-fixtures.mjs';

const require = createRequire(import.meta.url);
const { MemoryRoundFreezeFixture, RoundFreezeFixtureError } = require('../src/adapters/round-freeze-fixture/index.ts');
const { virtualAccount } = require('../src/modules/foundation/references.ts');
const clone = value => JSON.parse(JSON.stringify(value));

function configuration() {
  const initialization = participationInitialization();
  initialization.round.opensAtMs = 1500;
  return { realmId: 'freeze-boundary-realm', executionProfile: 'freeze-only-awaiting-provider',
    scope: clone(participationScope('freeze-boundary-scene')), initialization, limits: { maxStateBytes: 65536 } };
}

const messages = new Map();
function expectError(operation, code = 'INVALID_INPUT') {
  assert.throws(operation, error => {
    assert.ok(error instanceof RoundFreezeFixtureError);
    assert.equal(error.name, 'RoundFreezeFixtureError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    assert.doesNotMatch(error.message, /alice|bob|private|secret|sensitive|https?:/i);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    if (messages.has(code)) assert.equal(error.message, messages.get(code));
    else messages.set(code, error.message);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected error field: ${String(key)}`);
    }
    return true;
  });
}

function clockCommand(config, toTimeMs, clockRevision = 0, commandId = 'advance-boundary') {
  return { commandId, context: { ...config.scope, clockRevision }, actor: virtualAccount(config.scope, 'alice'),
    toTimeMs, reasonCode: 'test' };
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}
const encodedBytes = value => Buffer.byteLength(JSON.stringify(ordered(value)), 'utf8');
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

function normalizedConfiguration(config) {
  const result = clone(config);
  result.initialization.assets.accounts.sort((a, b) => a.accountId.localeCompare(b.accountId));
  result.initialization.assets.assets.sort((a, b) => a.assetId.localeCompare(b.assetId));
  result.initialization.assets.balances.sort((a, b) => a.accountId.localeCompare(b.accountId) || a.assetId.localeCompare(b.assetId));
  return result;
}

function independentState(config, advanceCount = 0) {
  const normalized = normalizedConfiguration(config), harness = participationHarness(config.initialization, config.scope);
  const times = [1500, 2000];
  for (let index = 0; index < advanceCount; index += 1) {
    harness.clock.advance(clockCommand(config, times[index], index, `advance-${index}`));
  }
  const configDigest = digest(`play402-round-freeze-config-v1:${JSON.stringify(ordered(normalized))}`);
  return {
    root: { schemaVersion: 1, config: normalized, configDigest, revision: advanceCount,
      checkpoints: harness.store.checkpoints(config.scope), freeze: null },
    view: { schemaVersion: 1, executionKind: 'simulated-round-freeze-fixture', realmId: config.realmId,
      executionProfile: config.executionProfile, configDigest, revision: advanceCount, participation: harness.ledger.read(), freeze: null },
  };
}

function configurationAtInspectionBytes(targetBytes, advanceCount = 0) {
  const config = configuration();
  const unused = config.initialization.assets.balances.find(row => row.accountId === 'alice' && row.assetId === 'other');
  unused.amountAtoms = '1';
  const baseline = encodedBytes(independentState(config, advanceCount).view);
  unused.amountAtoms = '10';
  const width = encodedBytes(independentState(config, advanceCount).view) - baseline;
  assert.ok(width > 0);
  const extraDigits = Math.floor((targetBytes - baseline) / width);
  unused.amountAtoms = `1${'0'.repeat(extraDigits)}`;
  const remaining = targetBytes - encodedBytes(independentState(config, advanceCount).view);
  config.realmId += 'x'.repeat(remaining);
  assert.equal(encodedBytes(independentState(config, advanceCount).view), targetBytes);
  return config;
}

function independentEmptyFreeze(config, commandId) {
  const { root, view } = independentState(config, 2);
  const [genesis, clock, participation] = root.checkpoints;
  const roster = { unitPriceAtoms: '1000000', totalTickets: '0', totalAmountAtoms: '0', entries: [] };
  const identity = { schemaVersion: 1, scope: config.scope, round: config.initialization.round,
    asset: view.participation.vault.asset, genesisDigest: genesis.digest, roster };
  const ticketSetDigest = digest(`play402-closed-ticket-evidence-v1:${JSON.stringify(ordered(identity))}`);
  const position = row => ({ revision: row.revision, digest: row.digest });
  const evidence = { ...identity, executionKind: 'simulated-closed-ticket-evidence', assurance: 'supplied-checkpoints-only',
    source: { genesis: position(genesis), clock: position(clock), participation: position(participation), nowMs: 2000 }, ticketSetDigest };
  const freezeIdentity = { realmId: config.realmId, configDigest: root.configDigest, ticketSetDigest };
  const freeze = { schemaVersion: 1, executionKind: 'simulated-round-freeze', authority: 'owned-memory-fixture',
    realmId: config.realmId, configDigest: root.configDigest,
    freezeId: `mock-freeze-${digest(`play402-round-freeze-fixture-v1:${JSON.stringify(ordered(freezeIdentity))}`)}`,
    createdByCommandId: commandId, frozenAtMs: 2000, rootRevision: 3, evidence };
  return { root: { ...root, revision: 3, freeze }, view: { ...view, revision: 3, freeze }, freeze };
}

test('RFB01 constructor rejects added authority and unsupported execution profiles', () => {
  for (const key of ['store', 'checkpoints', 'restore', 'reader', 'provider', 'callback', 'sourceId', 'mappingVersion']) {
    expectError(() => new MemoryRoundFreezeFixture({ ...configuration(), [key]: null }));
  }
  for (const profile of ['preset-ticket', 'draw-ready', '', null, undefined]) {
    expectError(() => new MemoryRoundFreezeFixture({ ...configuration(), executionProfile: profile }));
  }
  for (const maxStateBytes of [undefined, null, 0, -1, 1.5, '65536', 65537, Infinity]) {
    const config = configuration(); config.limits.maxStateBytes = maxStateBytes;
    expectError(() => new MemoryRoundFreezeFixture(config));
  }
  const tooSmall = configuration(); tooSmall.limits.maxStateBytes = 1;
  expectError(() => new MemoryRoundFreezeFixture(tooSmall), 'CAPACITY_EXCEEDED');
});

test('RFB02 pending targeted fault survives malformed rejected and unrelated operations', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config);
  const before = fixture.inspect();
  fixture.failNext({ operation: 'advance-clock', phase: 'before-operation' });
  expectError(() => fixture.advanceClock({ ...clockCommand(config, 1500), extra: 'secret' }));
  expectError(() => fixture.advanceClock(clockCommand(config, 1000)), 'OPERATION_REJECTED');
  expectError(() => fixture.failNext({ operation: 'freeze', phase: 'after-commit' }));
  assert.deepEqual(fixture.observeFreeze(), { revision: 0, freeze: null });
  assert.deepEqual(fixture.inspect(), before);
  expectError(() => fixture.advanceClock(clockCommand(config, 1500)), 'COMMIT_NOT_WRITTEN');
  assert.deepEqual(fixture.inspect(), before);
  assert.equal(fixture.advanceClock(clockCommand(config, 1500)).nowMs, 1500);
});

test('RFB03 accessor inputs are rejected without executing getters or changing memory', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config), before = fixture.inspect();
  let reads = 0;
  const getter = () => { reads += 1; throw new Error('private getter'); };
  const setup = configuration(); Object.defineProperty(setup.initialization.assets.balances[0], 'amountAtoms', { enumerable: true, get: getter });
  const advance = clockCommand(config, 1500); Object.defineProperty(advance, 'toTimeMs', { enumerable: true, get: getter });
  const freeze = { commandId: 'freeze-boundary' }; Object.defineProperty(freeze, 'context', { enumerable: true, get: getter });
  const fault = { operation: 'inspect' }; Object.defineProperty(fault, 'phase', { enumerable: true, get: getter });
  expectError(() => new MemoryRoundFreezeFixture(setup));
  expectError(() => fixture.advanceClock(advance));
  expectError(() => fixture.freeze(freeze));
  expectError(() => fixture.failNext(fault));
  assert.equal(reads, 0);
  assert.deepEqual(fixture.inspect(), before);
});

test('RFB04 reflection failures never inspect arbitrary thrown values or leak their diagnostics', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config), before = fixture.inspect();
  let thrownReads = 0;
  const thrown = new Proxy({}, {
    get() { thrownReads += 1; throw new Error('private thrown property'); },
    getPrototypeOf() { thrownReads += 1; throw new Error('private thrown prototype'); },
    ownKeys() { thrownReads += 1; throw new Error('private thrown keys'); },
  });
  for (const trap of ['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor']) {
    expectError(() => new MemoryRoundFreezeFixture(new Proxy(configuration(), { [trap]() { throw thrown; } })));
    expectError(() => fixture.advanceClock(new Proxy(clockCommand(config, 1500), { [trap]() { throw thrown; } })));
    expectError(() => fixture.freeze(new Proxy({ commandId: 'freeze', context: { ...config.scope, clockRevision: 0 } }, { [trap]() { throw thrown; } })));
  }
  for (const thrownValue of [null, undefined, 'https://private.example/secret', Symbol('secret'), () => {}]) {
    expectError(() => fixture.failNext(new Proxy({ operation: 'inspect', phase: 'before-operation' }, { ownKeys() { throw thrownValue; } })));
  }
  assert.equal(thrownReads, 0);
  assert.deepEqual(fixture.inspect(), before);
});

test('RFB05 the exact complete root byte limit includes normalized configuration and all original snapshots', () => {
  const config = configuration();
  for (let index = 0; index < 3; index += 1) config.limits.maxStateBytes = encodedBytes(independentState(config).root);
  assert.equal(config.limits.maxStateBytes, encodedBytes(independentState(config).root));
  const fixture = new MemoryRoundFreezeFixture(config);
  assert.deepEqual(fixture.inspect(), independentState(config).view);
  const short = clone(config); short.limits.maxStateBytes -= 1;
  assert.equal(encodedBytes(independentState(short).root), config.limits.maxStateBytes);
  expectError(() => new MemoryRoundFreezeFixture(short), 'CAPACITY_EXCEEDED');
});

test('RFB06 a staged root capacity failure keeps state and a matching fault for a valid replay', () => {
  const config = configuration();
  for (let index = 0; index < 3; index += 1) config.limits.maxStateBytes = encodedBytes(independentState(config, 2).root) - 1;
  assert.equal(encodedBytes(independentState(config, 2).root), config.limits.maxStateBytes + 1);
  assert.ok(encodedBytes(independentState(config, 1).root) <= config.limits.maxStateBytes);
  const fixture = new MemoryRoundFreezeFixture(config), first = clockCommand(config, 1500, 0, 'advance-0');
  fixture.advanceClock(first);
  const before = fixture.inspect();
  fixture.failNext({ operation: 'advance-clock', phase: 'before-operation' });
  expectError(() => fixture.advanceClock(clockCommand(config, 2000, 1, 'advance-1')), 'CAPACITY_EXCEEDED');
  assert.deepEqual(fixture.inspect(), before);
  expectError(() => fixture.advanceClock(first), 'COMMIT_NOT_WRITTEN');
  assert.deepEqual(fixture.inspect(), before);
  assert.equal(fixture.advanceClock(first).nowMs, 1500);
});

test('RFB07 constructor admits an exact full inspection and rejects one extra byte even when root fits', () => {
  const exact = configurationAtInspectionBytes(65536);
  const exactState = independentState(exact);
  assert.ok(encodedBytes(exact) < 65536);
  assert.ok(encodedBytes(exactState.root) < 65536);
  const fixture = new MemoryRoundFreezeFixture(exact);
  assert.equal(encodedBytes(fixture.inspect()), 65536);
  assert.deepEqual(fixture.inspect(), exactState.view);
  const oversized = clone(exact); oversized.realmId += 'x';
  assert.equal(encodedBytes(independentState(oversized).view), 65537);
  assert.ok(encodedBytes(independentState(oversized).root) < 65536);
  expectError(() => new MemoryRoundFreezeFixture(oversized), 'CAPACITY_EXCEEDED');
});

test('RFB08 a small command response cannot commit an oversized full inspection', () => {
  const config = configurationAtInspectionBytes(65537, 2);
  const candidate = independentState(config, 2);
  assert.ok(encodedBytes(candidate.root) < 65536);
  assert.ok(encodedBytes(candidate.view.participation.clock) < 65536);
  assert.ok(encodedBytes(independentState(config, 1).view) < 65536);
  const fixture = new MemoryRoundFreezeFixture(config), first = clockCommand(config, 1500, 0, 'advance-0');
  fixture.advanceClock(first);
  const before = fixture.inspect();
  fixture.failNext({ operation: 'advance-clock', phase: 'after-commit' });
  expectError(() => fixture.advanceClock(clockCommand(config, 2000, 1, 'advance-1')), 'CAPACITY_EXCEEDED');
  assert.deepEqual(fixture.inspect(), before);
  expectError(() => fixture.advanceClock(first), 'OBSERVATION_UNAVAILABLE');
  assert.deepEqual(fixture.inspect(), before);
  assert.equal(fixture.advanceClock(first).nowMs, 1500);
});

test('RFB09 constructor and method envelopes reject symbols cycles sparse arrays and executable values', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config), before = fixture.inspect();
  let calls = 0;
  const symbol = configuration(); symbol[Symbol('secret')] = true;
  const cycle = configuration(); cycle.initialization = cycle;
  const sparse = configuration(); delete sparse.initialization.assets.balances[1];
  const iterator = configuration(); iterator.initialization.assets.accounts[Symbol.iterator] = () => { calls += 1; throw new Error('private iterator'); };
  const serializer = configuration(); serializer.toJSON = () => { calls += 1; throw new Error('private serializer'); };
  const hidden = configuration(); Object.defineProperty(hidden, 'hidden', { value: 'secret', enumerable: false });
  const inherited = Object.assign(Object.create({ extra: 'secret' }), configuration());
  for (const value of [symbol, cycle, sparse, iterator, serializer, hidden, inherited,
    new Map(), new Set(), new Date(0), new Uint8Array(2), Promise.resolve(config)]) {
    expectError(() => new MemoryRoundFreezeFixture(value));
  }
  for (const value of [undefined, null, true, 1, 'secret', [], () => {}, Promise.resolve({})]) {
    expectError(() => fixture.applyParticipation(value));
    expectError(() => fixture.advanceClock(value));
    expectError(() => fixture.freeze(value));
    expectError(() => fixture.failNext(value));
  }
  assert.equal(calls, 0);
  assert.deepEqual(fixture.inspect(), before);
});

test('RFB10 complete input byte node and depth limits precede state reads or faults', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config), before = fixture.inspect();
  let deep = null;
  for (let index = 0; index < 18; index += 1) deep = { inner: deep };
  const malformed = [
    { commandId: 'a'.repeat(65537), context: { ...config.scope, clockRevision: 0 } },
    { commandId: '\u00e9'.repeat(32768), context: { ...config.scope, clockRevision: 0 } },
    { commandId: 'freeze', context: deep },
    { commandId: 'freeze', context: Array.from({ length: 10001 }, () => null) },
    { commandId: 'freeze', context: Array.from({ length: 9999 }, () => null) },
  ];
  fixture.failNext({ operation: 'freeze', phase: 'before-operation' });
  for (const input of malformed) expectError(() => fixture.freeze(input));
  assert.deepEqual(fixture.inspect(), before);
  fixture.advanceClock(clockCommand(config, 2000));
  expectError(() => fixture.freeze({ commandId: 'freeze', context: { ...config.scope, clockRevision: 1 } }), 'COMMIT_NOT_WRITTEN');
  assert.equal(fixture.observeFreeze().freeze, null);
});

function assertFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertFrozen(child);
}

test('RFB11 configuration commands and every inspection layer are detached without freezing caller inputs', () => {
  const config = configuration(), original = clone(config), fixture = new MemoryRoundFreezeFixture(config);
  const firstView = fixture.inspect();
  const advance = clockCommand(config, 1500), advanceBefore = clone(advance);
  const advanced = fixture.advanceClock(advance);
  assert.deepEqual(advance, advanceBefore);
  assert.equal(Object.isFrozen(advance), false);
  const submit = submitCommand(config.scope, 'detached-purchase', '2', 'alice', 1), submitBefore = clone(submit);
  const submitted = fixture.applyParticipation(submit);
  const tx = submitted.transaction;
  fixture.applyParticipation(approveCommand(config.scope, tx, 'approve-detached', 1));
  fixture.applyParticipation(executeCommand(config.scope, tx, 'execute-detached', 1));
  fixture.advanceClock(clockCommand(config, 2000, 1, 'close-detached'));
  const freezeInput = { commandId: 'freeze-detached', context: { ...config.scope, clockRevision: 2 } };
  const frozen = fixture.freeze(freezeInput), observed = fixture.observeFreeze(), view = fixture.inspect();
  for (const result of [firstView, advanced, submitted, frozen, observed, view]) assertFrozen(result);
  assert.deepEqual(config, original);
  assert.deepEqual(submit, submitBefore);
  assert.equal(Object.isFrozen(config), false);
  assert.equal(Object.isFrozen(config.initialization.assets.balances), false);
  assert.equal(Object.isFrozen(freezeInput), false);
  assert.throws(() => { view.participation.balances[0].amountAtoms = '0'; }, TypeError);
  assert.throws(() => { frozen.freeze.evidence.roster.entries[0].accountId = 'bob'; }, TypeError);
  config.initialization.assets.balances[0].amountAtoms = '0';
  config.scope.scenarioRevision += 1;
  advance.toTimeMs = 1999;
  submit.ticketCount = '8';
  freezeInput.commandId = 'another-command';
  assert.deepEqual(fixture.inspect(), view);
  assert.notEqual(fixture.inspect(), view);
  assert.notEqual(fixture.observeFreeze().freeze, frozen.freeze);
  assert.equal(view.participation.vault.amountAtoms, '2000000');
});

test('RFB12 pending freeze fault survives open-round rejection and wrong scope', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config);
  fixture.failNext({ operation: 'freeze', phase: 'after-commit' });
  expectError(() => fixture.freeze({ commandId: 'freeze-open', context: { ...config.scope, clockRevision: 0 } }), 'ROUND_NOT_CLOSED');
  expectError(() => fixture.freeze({ commandId: 'freeze-foreign', context: { ...config.scope, scenarioId: 'foreign', clockRevision: 0 } }), 'OPERATION_REJECTED');
  fixture.advanceClock(clockCommand(config, 2000));
  const input = { commandId: 'freeze-closed', context: { ...config.scope, clockRevision: 1 } };
  expectError(() => fixture.freeze(input), 'COMMIT_OUTCOME_UNKNOWN');
  const saved = fixture.observeFreeze();
  assert.equal(saved.freeze.createdByCommandId, 'freeze-closed');
  assert.equal(fixture.freeze(input).applied, false);
  assert.deepEqual(fixture.observeFreeze(), saved);
});

test('RFB13 fault setup is exact and invalid replacement cannot consume the original read fault', () => {
  const fixture = new MemoryRoundFreezeFixture(configuration());
  for (const input of [
    {}, { operation: 'inspect' }, { phase: 'before-operation' },
    { operation: 'random-request', phase: 'before-operation' },
    { operation: 'inspect', phase: 'after-commit' },
    { operation: 'observe-freeze', phase: 'after-commit' },
    { operation: 'freeze', phase: 'before-read' },
    { operation: 'freeze', phase: 'before-operation', repeat: 2 },
  ]) expectError(() => fixture.failNext(input));
  fixture.failNext({ operation: 'inspect', phase: 'before-operation' });
  expectError(() => fixture.failNext({ operation: 'observe-freeze', phase: 'before-operation' }));
  assert.deepEqual(fixture.observeFreeze(), { revision: 0, freeze: null });
  expectError(() => fixture.inspect(), 'OBSERVATION_UNAVAILABLE');
  assert.equal(fixture.inspect().revision, 0);
  fixture.failNext({ operation: 'observe-freeze', phase: 'before-operation' });
  assert.equal(fixture.inspect().freeze, null);
  expectError(() => fixture.observeFreeze(), 'OBSERVATION_UNAVAILABLE');
  assert.deepEqual(fixture.observeFreeze(), { revision: 0, freeze: null });
});

test('RFB14 fixture execution never calls network randomness wall clocks or scheduled work', () => {
  const config = configuration();
  const replacements = [[globalThis, 'fetch'], [globalThis, 'setTimeout'], [globalThis, 'setInterval'],
    [globalThis, 'setImmediate'], [globalThis, 'queueMicrotask'], [Date, 'now'], [Math, 'random']];
  const originals = replacements.map(([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)]);
  let calls = 0;
  try {
    for (const [target, key] of replacements) Object.defineProperty(target, key, {
      configurable: true, writable: true, value() { calls += 1; throw new Error('private forbidden action'); },
    });
    const fixture = new MemoryRoundFreezeFixture(config);
    fixture.advanceClock(clockCommand(config, 2000));
    const output = fixture.freeze({ commandId: 'freeze-empty', context: { ...config.scope, clockRevision: 1 } });
    assert.equal(output.freeze.evidence.roster.totalTickets, '0');
    assert.equal(fixture.inspect().participation.vault.disposition, 'held-unsettled');
    assert.equal(fixture.observeFreeze().freeze.freezeId, output.freeze.freezeId);
    assert.equal(calls, 0);
  } finally {
    for (const [target, key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete target[key];
    }
  }
});

test('RFB15 the public internal fixture surface cannot accept a random ticket or upgrade a frozen profile', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config);
  const methods = Object.getOwnPropertyNames(MemoryRoundFreezeFixture.prototype).filter(name => name !== 'constructor').sort();
  assert.deepEqual(methods, ['advanceClock', 'applyParticipation', 'failNext', 'freeze', 'inspect', 'observeFreeze']);
  assert.deepEqual(Object.keys(fixture), []);
  fixture.advanceClock(clockCommand(config, 2000));
  const input = { commandId: 'freeze-plain', context: { ...config.scope, clockRevision: 1 } };
  for (const key of ['ticketNumber', 'winningTicket', 'randomInput', 'sourceId', 'mappingVersion', 'executionProfile']) {
    expectError(() => fixture.freeze({ ...input, [key]: '1' }));
  }
  fixture.freeze(input);
  const output = fixture.inspect();
  assert.equal(output.executionProfile, 'freeze-only-awaiting-provider');
  assert.doesNotMatch(JSON.stringify(output), /"(?:winner|settled|randomness-requested|payment-success|refund|nextRound|randomInput)"\s*:/);
  const second = new MemoryRoundFreezeFixture(config);
  assert.equal(second.inspect().freeze, null);
  assert.equal(second.inspect().revision, 0);
  assert.equal(second.inspect().configDigest, output.configDigest);
  assert.notEqual(second.inspect().participation.clock.nowMs, output.participation.clock.nowMs);
});

test('RFB16 reflection can run caller code but a later operation stages from the current owned root', () => {
  const config = configuration(), fixture = new MemoryRoundFreezeFixture(config);
  const outer = clockCommand(config, 2000, 1, 'outer-advance');
  let entered = false, effects = 0;
  const input = new Proxy(outer, {
    ownKeys(target) {
      if (!entered) {
        entered = true;
        fixture.advanceClock(clockCommand(config, 1500, 0, 'inner-advance'));
        effects += 1;
      }
      return Reflect.ownKeys(target);
    },
  });
  const output = fixture.advanceClock(input);
  assert.equal(effects, 1);
  assert.equal(output.nowMs, 2000);
  assert.deepEqual(output.history.map(row => row.commandId), ['inner-advance', 'outer-advance']);
  assert.equal(fixture.inspect().revision, 2);
  assert.equal(fixture.inspect().participation.clock.context.clockRevision, 2);
  assert.equal(Object.isFrozen(outer), false);
});

test('RFB17 first freeze capacity failure leaves no partial record and preserves both fault phases', () => {
  const longCommandId = 'f'.repeat(128), shortCommandId = 'f';
  for (const phase of ['before-operation', 'after-commit']) {
    const config = configuration();
    for (let index = 0; index < 3; index += 1) {
      config.limits.maxStateBytes = encodedBytes(independentEmptyFreeze(config, longCommandId).root) - 1;
    }
    const oversized = independentEmptyFreeze(config, longCommandId), permitted = independentEmptyFreeze(config, shortCommandId);
    assert.equal(encodedBytes(oversized.root), config.limits.maxStateBytes + 1);
    assert.ok(encodedBytes(permitted.root) <= config.limits.maxStateBytes);
    assert.ok(encodedBytes(oversized.view) < 65536);
    const fixture = new MemoryRoundFreezeFixture(config);
    fixture.advanceClock(clockCommand(config, 1500, 0, 'advance-0'));
    fixture.advanceClock(clockCommand(config, 2000, 1, 'advance-1'));
    const before = fixture.inspect(), context = { ...config.scope, clockRevision: 2 };
    fixture.failNext({ operation: 'freeze', phase });
    expectError(() => fixture.freeze({ commandId: longCommandId, context }), 'CAPACITY_EXCEEDED');
    assert.deepEqual(fixture.inspect(), before);
    assert.deepEqual(fixture.observeFreeze(), { revision: 2, freeze: null });
    expectError(() => fixture.freeze({ commandId: shortCommandId, context }),
      phase === 'before-operation' ? 'COMMIT_NOT_WRITTEN' : 'COMMIT_OUTCOME_UNKNOWN');
    if (phase === 'before-operation') {
      assert.deepEqual(fixture.inspect(), before);
      assert.deepEqual(fixture.observeFreeze(), { revision: 2, freeze: null });
      assert.deepEqual(fixture.freeze({ commandId: shortCommandId, context }), { applied: true, freeze: permitted.freeze });
    } else {
      assert.deepEqual(fixture.observeFreeze(), { revision: 3, freeze: permitted.freeze });
      assert.deepEqual(fixture.freeze({ commandId: shortCommandId, context }), { applied: false, freeze: permitted.freeze });
    }
    assert.deepEqual(fixture.inspect(), permitted.view);
    assert.deepEqual(fixture.observeFreeze(), { revision: 3, freeze: permitted.freeze });
  }
});
