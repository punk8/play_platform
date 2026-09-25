import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectClosedTicketEvidence, locateClosedTicket } from '../src/adapters/closed-ticket-evidence/index.ts';
import { participationHarness, participationInitialization } from './participation-fixtures.mjs';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { StoredParticipation } from '../src/adapters/mock/participation-ledger.ts';
import { StoredVirtualClock } from '../src/adapters/mock/virtual-clock.ts';
import { StoredAssetGenesis } from '../src/adapters/mock/asset-genesis.ts';

const clone = value => JSON.parse(JSON.stringify(value));

function fixture({ closed = true, purchased = true } = {}) {
  const initialization = participationInitialization();
  const harness = participationHarness(initialization);
  if (purchased) {
    harness.buy('first', '2', 'alice');
    harness.buy('second', '3', 'bob');
    harness.buy('third', '1', 'alice');
  }
  if (closed) harness.advance(2000, 'fixture-cutoff');
  const state = harness.ledger.read();
  return { harness, source: clone({ scope: harness.scope, round: initialization.round,
    asset: state.vault.asset, genesisDigest: state.genesisDigest,
    checkpoints: harness.store.checkpoints(harness.scope) }) };
}

const messages = new Map();
function expectError(operation, code = 'INVALID_EVIDENCE') {
  assert.throws(operation, error => {
    assert.equal(error.name, 'ClosedTicketEvidenceError');
    assert.equal(error.code, code);
    assert.equal(typeof error.message, 'string');
    assert.match(error.message, /^[\x20-\x7e]+$/);
    assert.doesNotMatch(error.message, /alice|bob|entry-unit|private|secret|sensitive|https?:/i);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    if (messages.has(code)) assert.equal(error.message, messages.get(code));
    else messages.set(code, error.message);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected public error field: ${String(key)}`);
    }
    return true;
  });
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}
const digest = value => createHash('sha256').update(JSON.stringify(ordered(value)), 'utf8').digest('hex');
function rechecksum(snapshot) {
  snapshot.digest = digest({ schemaVersion: 1, key: snapshot.key, revision: snapshot.revision,
    valueDigest: digest(snapshot.value) });
}

test('CEB01 exact source and lookup envelopes reject malformed missing and extra fields', () => {
  const { source } = fixture();
  for (const malformed of [undefined, null, true, 1, 'private', [], () => source]) {
    expectError(() => inspectClosedTicketEvidence(malformed));
    expectError(() => locateClosedTicket(malformed));
  }
  for (const key of Object.keys(source)) {
    const missing = clone(source); delete missing[key];
    expectError(() => inspectClosedTicketEvidence(missing));
  }
  expectError(() => inspectClosedTicketEvidence({ ...source, extra: 'private' }));
  for (const lookup of [{ source }, { ticketNumber: '1' }, { source, ticketNumber: '1', winner: 'alice' }]) {
    expectError(() => locateClosedTicket(lookup));
  }
});

test('CEB02 missing duplicate extra foreign and derived snapshots are rejected as complete inputs', () => {
  const { source } = fixture();
  const cases = [
    checkpoints => { checkpoints.pop(); },
    checkpoints => { checkpoints[2] = clone(checkpoints[0]); },
    checkpoints => { checkpoints.push(clone(checkpoints[0])); },
    checkpoints => { checkpoints[1].key.scope.scenarioId = 'another-scope'; rechecksum(checkpoints[1]); },
    checkpoints => { checkpoints[2].key.namespace = 'participation-read-model'; rechecksum(checkpoints[2]); },
    checkpoints => { checkpoints[2].key.recordId = 'other'; rechecksum(checkpoints[2]); },
  ];
  for (const change of cases) {
    const input = clone(source); change(input.checkpoints);
    const before = clone(input);
    expectError(() => inspectClosedTicketEvidence(input));
    expectError(() => locateClosedTicket({ source: input, ticketNumber: '1' }));
    assert.deepEqual(input, before);
  }
});

test('CEB03 complete scope round asset and genesis bindings reject independently', () => {
  const { source } = fixture();
  const changes = [
    input => { input.scope.mode = 'testnet'; },
    input => { input.scope.environmentId = 'another-environment'; },
    input => { input.scope.scenarioId = 'another-scenario'; },
    input => { input.scope.scenarioRevision += 1; },
    input => { input.scope.schemaVersion = 2; },
    input => { input.scope.extra = 'private'; },
    input => { input.round.roundId = 'other-round'; },
    input => { input.round.ruleVersion = 'other-rule'; },
    input => { input.round.assetId = 'other'; },
    input => { input.round.opensAtMs += 1; },
    input => { input.round.closesAtMs += 1; },
    input => { input.round.limits.perPurchaseTickets = '11'; },
    input => { input.round.limits.perAccountTickets = '16'; },
    input => { input.round.limits.roundTickets = '21'; },
    input => { input.round.limits.extra = 'private'; },
    input => { input.asset.kind = 'chain-asset'; },
    input => { input.asset.scope.scenarioId = 'other'; },
    input => { input.asset.assetId = 'other'; },
    input => { input.asset.symbol = 'OTHER-U'; },
    input => { input.asset.decimals = 18; },
    input => { input.asset.extra = 'private'; },
    input => { input.genesisDigest = 'a'.repeat(64); },
    input => { input.genesisDigest = input.genesisDigest.toUpperCase(); },
    input => { input.genesisDigest = '0'.repeat(63); },
  ];
  for (const change of changes) {
    const input = clone(source); change(input);
    expectError(() => inspectClosedTicketEvidence(input));
  }
});

test('CEB04 checksum damage and rechecksummed forged execution rights fail replay', () => {
  const { source } = fixture();
  const corrupt = clone(source); corrupt.checkpoints[2].digest = 'f'.repeat(64);
  expectError(() => inspectClosedTicketEvidence(corrupt));
  const changes = [
    snapshot => { snapshot.value.records[2].result.receipt.firstTicket = '2'; },
    snapshot => { snapshot.value.records[2].result.receipt.lastTicket = '3'; },
    snapshot => { snapshot.value.records[2].result.receipt.amountAtoms = '1'; },
    snapshot => { snapshot.value.records[2].result.receipt.accountId = 'bob'; },
    snapshot => { snapshot.value.records[2].result.status = 'failed'; },
    snapshot => { snapshot.value.records[2].atMs = 1999; },
    snapshot => { snapshot.revision -= 1; },
  ];
  for (const change of changes) {
    const input = clone(source), snapshot = input.checkpoints.find(row => row.key.namespace === 'participation');
    change(snapshot); rechecksum(snapshot);
    expectError(() => inspectClosedTicketEvidence(input));
  }
});

test('CEB05 lookup only accepts canonical positive integer strings and source validation comes first', () => {
  const { source } = fixture();
  for (const ticketNumber of [undefined, null, 0, 1, -1, 1n, true, '', '0', '-1', '+1', '01', '1.0',
    '1e0', '1e6', ' 1', '1 ', '1\n', '0x1', 'Infinity', 'NaN', '1/1', {}, []]) {
    expectError(() => locateClosedTicket({ source, ticketNumber }));
  }
  for (const ticketNumber of ['7', '9007199254740993']) {
    expectError(() => locateClosedTicket({ source, ticketNumber }), 'TICKET_OUT_OF_RANGE');
  }
  const open = fixture({ closed: false }).source;
  expectError(() => locateClosedTicket({ source: open, ticketNumber: '0' }));
  expectError(() => locateClosedTicket({ source: open, ticketNumber: '7' }), 'ROUND_NOT_CLOSED');
  const corrupt = clone(open); corrupt.checkpoints[0].digest = '0'.repeat(64);
  expectError(() => inspectClosedTicketEvidence(corrupt));
  expectError(() => locateClosedTicket({ source: corrupt, ticketNumber: '7' }));
});

test('CEB06 malformed nested snapshot and binding fields are never normalized or ignored', () => {
  const { source } = fixture();
  const changes = [
    input => { delete input.round.limits; },
    input => { input.round.status = 'closed'; },
    input => { input.round.limits.roundTickets = '020'; },
    input => { input.round.limits.perPurchaseTickets = 10; },
    input => { delete input.asset.scope; },
    input => { delete input.asset.decimals; },
    input => { input.asset.decimals = '6'; },
    input => { input.checkpoints = {}; },
    input => { delete input.checkpoints[0].digest; },
    input => { input.checkpoints[0].extra = 'private'; },
    input => { input.checkpoints[0].revision = '0'; },
    input => { input.checkpoints[0].key.extra = 'private'; },
    input => { input.checkpoints[0].schemaVersion = 2; },
    input => { input.checkpoints[0].value.initialization.balances[0].amountAtoms = '01000000'; rechecksum(input.checkpoints[0]); },
    input => { input.checkpoints[1].value.nowMs = 1999; rechecksum(input.checkpoints[1]); },
  ];
  for (const change of changes) {
    const input = clone(source); change(input);
    expectError(() => inspectClosedTicketEvidence(input));
  }
});

test('CEB07 root nested and array-slot accessors are rejected without executing getters', () => {
  const { source } = fixture();
  let reads = 0;
  const getter = () => { reads += 1; throw new Error('private getter was called'); };
  const root = clone(source); Object.defineProperty(root, 'scope', { enumerable: true, get: getter });
  const nested = clone(source); Object.defineProperty(nested.asset, 'symbol', { enumerable: true, get: getter });
  const slot = clone(source); Object.defineProperty(slot.checkpoints, '0', { enumerable: true, get: getter });
  const serializer = clone(source); Object.defineProperty(serializer, 'toJSON', { enumerable: true, get: getter });
  const lookup = { source: clone(source) }; Object.defineProperty(lookup, 'ticketNumber', { enumerable: true, get: getter });
  for (const value of [root, nested, slot, serializer]) expectError(() => inspectClosedTicketEvidence(value));
  expectError(() => locateClosedTicket(lookup));
  assert.equal(reads, 0);
});

test('CEB08 reflection failures discard arbitrary thrown values without inspecting their properties', () => {
  let thrownReads = 0;
  const thrown = new Proxy({}, {
    get() { thrownReads += 1; throw new Error('private thrown property'); },
    getPrototypeOf() { thrownReads += 1; throw new Error('private thrown prototype'); },
    ownKeys() { thrownReads += 1; throw new Error('private thrown keys'); },
  });
  for (const trap of ['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor']) {
    const value = new Proxy(fixture().source, { [trap]() { throw thrown; } });
    expectError(() => inspectClosedTicketEvidence(value));
  }
  for (const thrownValue of [null, undefined, 'https://private.example/secret', Symbol('secret'), () => {}]) {
    const value = new Proxy(fixture().source, { ownKeys() { throw thrownValue; } });
    expectError(() => inspectClosedTicketEvidence(value));
  }
  assert.equal(thrownReads, 0);
});

test('CEB09 symbols cycles sparse arrays and non-data objects fail without foreign callbacks', () => {
  const { source } = fixture();
  let calls = 0;
  const withSymbol = clone(source); withSymbol[Symbol('secret')] = true;
  const cycle = clone(source); cycle.scope = cycle;
  const sparse = clone(source); delete sparse.checkpoints[1];
  const iterator = clone(source); iterator.checkpoints[Symbol.iterator] = () => { calls += 1; throw new Error('private iterator'); };
  const toJson = clone(source); toJson.toJSON = () => { calls += 1; throw new Error('private serializer'); };
  const hidden = clone(source); Object.defineProperty(hidden, 'hidden', { value: 'private', enumerable: false });
  const inherited = Object.assign(Object.create({ inherited: 'private' }), source);
  for (const value of [withSymbol, cycle, sparse, iterator, toJson, hidden, inherited,
    new Date(0), new Map(), new Set(), new Uint8Array(2), Promise.resolve(source)]) {
    expectError(() => inspectClosedTicketEvidence(value));
  }
  for (const badValue of [undefined, NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, 1n]) {
    expectError(() => inspectClosedTicketEvidence({ ...source, scope: badValue }));
  }
  assert.equal(calls, 0);
});

test('CEB10 the complete source and lookup wrapper enforce representation limits', () => {
  const { source } = fixture();
  const long = { ...clone(source), genesisDigest: 'a'.repeat(65537) };
  const wide = { ...clone(source), checkpoints: Array.from({ length: 10001 }, () => null) };
  let deep = null;
  for (let index = 0; index < 18; index += 1) deep = { inner: deep };
  const nested = { ...clone(source), checkpoints: deep };
  const many = { ...clone(source), checkpoints: Array.from({ length: 9999 }, () => null) };
  for (const value of [long, wide, nested, many]) {
    expectError(() => inspectClosedTicketEvidence(value));
    expectError(() => locateClosedTicket({ source: value, ticketNumber: '1' }));
  }
  expectError(() => locateClosedTicket({ source, ticketNumber: '9'.repeat(65536) }));
  const multibyte = { ...clone(source), genesisDigest: '\u00e9'.repeat(32768) };
  expectError(() => inspectClosedTicketEvidence(multibyte));
});

function assertFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertFrozen(child);
}

test('CEB11 results are detached frozen and preserve input and retained in-memory checkpoints', () => {
  const { source, harness } = fixture(), before = clone(source);
  const saved = clone(harness.store.checkpoints(harness.scope));
  const output = inspectClosedTicketEvidence(source), lookup = locateClosedTicket({ source, ticketNumber: '3' });
  assertFrozen(output); assertFrozen(lookup);
  assert.equal(Object.isFrozen(source), false);
  assert.equal(Object.isFrozen(source.checkpoints), false);
  assert.notEqual(output.scope, source.scope);
  assert.notEqual(output.round, source.round);
  assert.notEqual(output.asset, source.asset);
  assert.throws(() => { output.roster.entries[0].accountId = 'bob'; }, TypeError);
  assert.deepEqual(inspectClosedTicketEvidence(clone(source)), output);
  assert.deepEqual(source, before);
  assert.deepEqual(harness.store.checkpoints(harness.scope), saved);
  source.round.ruleVersion = 'other-rule';
  assert.equal(output.round.ruleVersion, 'entry-v1');
});

test('CEB12 inspection and lookup invoke no mutation network randomness or live clock actions', () => {
  const { source } = fixture();
  const replacements = [
    [MemorySnapshotStore.prototype, 'compareAndSwap'],
    [StoredParticipation.prototype, 'initialize'], [StoredParticipation.prototype, 'apply'],
    [StoredVirtualClock.prototype, 'initialize'], [StoredVirtualClock.prototype, 'advance'],
    [StoredAssetGenesis.prototype, 'initialize'],
    [globalThis, 'fetch'], [globalThis, 'setTimeout'], [globalThis, 'setInterval'],
    [Date, 'now'], [Math, 'random'],
  ];
  const originals = replacements.map(([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)]);
  let calls = 0;
  try {
    for (const [target, key] of replacements) Object.defineProperty(target, key, {
      configurable: true, writable: true, value() { calls += 1; throw new Error('private forbidden action'); },
    });
    assert.equal(inspectClosedTicketEvidence(source).roster.totalTickets, '6');
    assert.equal(locateClosedTicket({ source, ticketNumber: '6' }).ticket.accountId, 'alice');
    assert.equal(calls, 0);
  } finally {
    for (const [target, key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete target[key];
    }
  }
});

test('CEB13 supplied older coherent rights can pass but never claim latest or live completeness', () => {
  const initialization = participationInitialization(), harness = participationHarness(initialization);
  harness.buy('old-first', '2', 'alice');
  const oldParticipation = clone(harness.store.checkpoints(harness.scope).find(row => row.key.namespace === 'participation'));
  harness.buy('new-second', '3', 'bob'); harness.advance(2000, 'close');
  const state = harness.ledger.read();
  const current = clone({ scope: harness.scope, round: initialization.round, asset: state.vault.asset,
    genesisDigest: state.genesisDigest, checkpoints: harness.store.checkpoints(harness.scope) });
  const older = clone(current);
  older.checkpoints[older.checkpoints.findIndex(row => row.key.namespace === 'participation')] = oldParticipation;
  const acceptedOld = inspectClosedTicketEvidence(older), acceptedCurrent = inspectClosedTicketEvidence(current);
  assert.equal(acceptedOld.roster.totalTickets, '2');
  assert.equal(acceptedCurrent.roster.totalTickets, '5');
  assert.equal(acceptedOld.assurance, 'supplied-checkpoints-only');
  assert.equal(acceptedCurrent.assurance, 'supplied-checkpoints-only');
  assert.notEqual(acceptedOld.ticketSetDigest, acceptedCurrent.ticketSetDigest);
  assert.doesNotMatch(JSON.stringify(acceptedOld), /"(?:latest|authoritative|complete|frozen|winner|settled)"\s*:/);
});

test('CEB14 empty and single-wallet evidence preserves inspection without selecting special-round policy', () => {
  const empty = fixture({ purchased: false }).source;
  const result = inspectClosedTicketEvidence(empty);
  assert.deepEqual(result.roster, { unitPriceAtoms: '1000000', totalTickets: '0', totalAmountAtoms: '0', entries: [] });
  expectError(() => locateClosedTicket({ source: empty, ticketNumber: '1' }), 'TICKET_OUT_OF_RANGE');
  const initialization = participationInitialization(), harness = participationHarness(initialization);
  harness.buy('only-account', '2', 'alice'); harness.advance(2000, 'close');
  const state = harness.ledger.read();
  const source = clone({ scope: harness.scope, round: initialization.round, asset: state.vault.asset,
    genesisDigest: state.genesisDigest, checkpoints: harness.store.checkpoints(harness.scope) });
  const ticket = locateClosedTicket({ source, ticketNumber: '2' });
  assert.equal(ticket.ticket.accountId, 'alice');
  assert.equal(ticket.evidence.roster.totalTickets, '2');
  assert.doesNotMatch(JSON.stringify(ticket), /"(?:winner|skip|refund|cancel|nextRound|settled)"\s*:/);
});

test('CEB15 otherwise valid source and lookup envelopes enforce the exact full-input byte ceiling', () => {
  const encodedBytes = value => Buffer.byteLength(JSON.stringify(ordered(value)), 'utf8');
  const lookup = source => ({ source, ticketNumber: '1' });
  function sourceSizedTo(bytes, envelope = source => source) {
    const { source } = fixture();
    const genesis = source.checkpoints.find(row => row.key.namespace === 'asset-genesis');
    const participation = source.checkpoints.find(row => row.key.namespace === 'participation');
    const unused = genesis.value.initialization.balances.find(row => row.accountId === 'alice' && row.assetId === 'other');
    unused.amountAtoms = '1';
    function bind() {
      rechecksum(genesis);
      source.genesisDigest = genesis.digest;
      participation.value.genesisDigest = genesis.digest;
      rechecksum(participation);
    }
    bind();
    const additional = bytes - encodedBytes(envelope(source));
    assert.ok(additional > 0);
    unused.amountAtoms += '0'.repeat(additional);
    bind();
    assert.equal(encodedBytes(envelope(source)), bytes);
    return source;
  }
  const exactSource = sourceSizedTo(65536);
  assert.equal(inspectClosedTicketEvidence(exactSource).roster.totalTickets, '6');
  assert.ok(encodedBytes(lookup(exactSource)) > 65536);
  expectError(() => locateClosedTicket(lookup(exactSource)));

  const oversizedSource = sourceSizedTo(65537);
  const independentReplay = new StoredParticipation(new MemorySnapshotStore(oversizedSource.checkpoints), oversizedSource.scope).read();
  assert.equal(independentReplay.round.totalTickets, '6');
  assert.equal(independentReplay.vault.amountAtoms, '6000000');
  expectError(() => inspectClosedTicketEvidence(oversizedSource));

  const exactLookupSource = sourceSizedTo(65536, lookup);
  assert.equal(locateClosedTicket(lookup(exactLookupSource)).ticket.accountId, 'alice');
  const oversizedLookupSource = sourceSizedTo(65537, lookup);
  assert.ok(encodedBytes(oversizedLookupSource) < 65536);
  assert.equal(inspectClosedTicketEvidence(oversizedLookupSource).roster.totalTickets, '6');
  expectError(() => locateClosedTicket(lookup(oversizedLookupSource)));
});
