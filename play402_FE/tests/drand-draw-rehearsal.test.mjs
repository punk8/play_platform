import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { MemoryRoundFreezeFixture } from '../src/adapters/round-freeze-fixture/index.ts';
import { mapRandomToTicket } from '../src/adapters/random-ticket-mapper/index.ts';
import { timeOf } from '../src/adapters/drand-round-planner/index.ts';
import { openDrawScene, bindFreeze, receiveBeacon, fixResult, DrandDrawRehearsalError } from '../src/adapters/drand-draw-rehearsal/index.ts';
import { roundHarness, threeBatchRound, clone, digest, assertDeepFrozen } from './round-freeze-fixtures.mjs';

const beacons = JSON.parse(await readFile(new URL('../../x402/test/fixtures/drand-evmnet-beacons.json', import.meta.url), 'utf8'));
const vectors = JSON.parse(await readFile(new URL('./drand-draw-vectors.json', import.meta.url), 'utf8'));
const CHAIN_HASH = '04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3';
const TWO_POW_255_PLUS_1 = ((1n << 255n) + 1n).toString();

const sceneConfig = (overrides = {}) => ({
  sceneId: 'draw-rehearsal-one',
  realmId: 'round-freeze-realm',
  scope: { mode: 'local-mock', environmentId: 'unit-tests', schemaVersion: 1, scenarioId: 'round-freeze-fixture', scenarioRevision: 0 },
  source: { beaconId: 'evmnet', chainHash: CHAIN_HASH, scheme: 'bls-bn254-unchained-on-g1', genesisTime: 1727521075, period: 3 },
  mapping: { algorithm: 'rejection-sampling-v1', randomWidthBits: 256 },
  marginRounds: 20,
  failurePolicy: 'unmappable-final-no-redraw',
  rulesVersion: 'playpot-v1.3-20260909',
  ...overrides,
});

const beaconFor = round => beacons.beacons.find(b => Number(b.round) === round);
const responseFor = round => {
  const b = beaconFor(round);
  return { round, signature: BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0') };
};
/** Bind at exactly the margin before the real round-1000 beacon, so that beacon can fulfil the rehearsal. */
const BIND_AT = String(BigInt(timeOf('1000')) - 60n);

function frozenScene(config = sceneConfig()) {
  const h = threeBatchRound(MemoryRoundFreezeFixture);
  const freeze = h.fixture.freeze(h.freezeCommand()).freeze;
  const state = openDrawScene(config);
  return { h, freeze, state };
}

function expectError(operation, code) {
  assert.throws(operation, error => {
    assert.ok(error instanceof DrandDrawRehearsalError, `expected DrandDrawRehearsalError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.name, 'DrandDrawRehearsalError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected field: ${String(key)}`);
    }
    return true;
  });
}

test('DR01 a scene opens with the source, mapping and failure policy bound, and rejects anything else', () => {
  const state = openDrawScene(sceneConfig());
  assert.equal(state.executionProfile, 'drand-bound-rehearsal-v1');
  assert.equal(state.phase, 'open');
  assert.equal(state.request, null);
  assert.equal(state.beacon, null);
  assert.equal(state.result, null);
  assert.match(state.configDigest, /^[a-f0-9]{64}$/);
  assert.equal(state.configDigest, digest(sceneConfig(), 'play402-drand-draw-rehearsal-v1:config:'), 'sha256 of the canonical configuration');
  assertDeepFrozen(assert, state);
  assert.deepEqual(openDrawScene(sceneConfig()), state, 'deterministic');

  expectError(() => openDrawScene(sceneConfig({ source: { ...sceneConfig().source, chainHash: CHAIN_HASH.replace(/.$/, '0') } })), 'SOURCE_MISMATCH');
  expectError(() => openDrawScene(sceneConfig({ source: { ...sceneConfig().source, scheme: 'bls-unchained-on-g1' } })), 'SOURCE_MISMATCH');
  expectError(() => openDrawScene(sceneConfig({ source: { ...sceneConfig().source, period: 30 } })), 'SOURCE_MISMATCH');
  expectError(() => openDrawScene(sceneConfig({ source: { ...sceneConfig().source, genesisTime: 1727521076 } })), 'SOURCE_MISMATCH');
  expectError(() => openDrawScene(sceneConfig({ mapping: { algorithm: 'naive-modulo', randomWidthBits: 256 } })), 'INVALID_INPUT');
  expectError(() => openDrawScene(sceneConfig({ mapping: { algorithm: 'rejection-sampling-v1', randomWidthBits: 255 } })), 'INVALID_INPUT');
  expectError(() => openDrawScene(sceneConfig({ marginRounds: 0 })), 'INVALID_INPUT');
  expectError(() => openDrawScene(sceneConfig({ failurePolicy: 'redraw' })), 'INVALID_INPUT');
  expectError(() => openDrawScene(sceneConfig({ rulesVersion: 'playpot-v1.2' })), 'INVALID_INPUT');
  expectError(() => openDrawScene({ ...sceneConfig(), extra: 1 }), 'INVALID_INPUT');
  expectError(() => openDrawScene(null), 'INVALID_INPUT');
});

test('DR02 binding a real freeze creates exactly one request bound to the freeze and a future beacon', () => {
  const { freeze, state } = frozenScene();
  const bound = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT });
  assert.equal(bound.applied, true);
  const r = bound.state.request;
  assert.equal(bound.state.phase, 'bound');
  assert.equal(r.freezeId, freeze.freezeId);
  assert.equal(r.ticketSetDigest, freeze.evidence.ticketSetDigest);
  assert.equal(r.totalTickets, '6');
  assert.equal(r.boundAtSeconds, BIND_AT);
  assert.equal(r.currentRound, '980');
  assert.equal(r.targetRound, '1000');
  assert.equal(r.targetTime, timeOf('1000'));
  assert.match(r.requestId, /^mock-request-[a-f0-9]{64}$/);
  assert.equal(r.requestId, `mock-request-${digest({ sceneId: 'draw-rehearsal-one', configDigest: state.configDigest, freezeId: freeze.freezeId, ticketSetDigest: freeze.evidence.ticketSetDigest, targetRound: '1000' }, 'play402-drand-draw-rehearsal-v1:')}`,
    'bound to the scene, its configuration, the freeze, the ticket set and the target round');
  assert.deepEqual(bound.state.freeze, freeze, 'the freeze record is kept verbatim');
  assertDeepFrozen(assert, bound.state);
  // The request identity is derived from the scene, the freeze and the target, nothing else.
  const again = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT });
  assert.deepEqual(again.state, bound.state);
});

test('DR03 rebinding the same freeze is idempotent; a different freeze is a conflict', () => {
  const { freeze, state } = frozenScene();
  const bound = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT }).state;
  const repeat = bindFreeze({ state: bound, freeze, bindingTimestampSeconds: String(BigInt(BIND_AT) + 30n) });
  assert.equal(repeat.applied, false);
  assert.deepEqual(repeat.state, bound, 'a later clock does not move the target of an existing request');

  const other = roundHarness(MemoryRoundFreezeFixture);
  other.advance(1500); other.buy('a', '2'); other.buy('b', '3', 'bob'); other.buy('d', '2', 'bob'); other.advance(2000);
  assert.equal(other.fixture.inspect().participation.round.totalTickets, '7');
  const otherFreeze = other.fixture.freeze(other.freezeCommand('freeze-two')).freeze;
  assert.notEqual(otherFreeze.freezeId, freeze.freezeId);
  expectError(() => bindFreeze({ state: bound, freeze: otherFreeze, bindingTimestampSeconds: BIND_AT }), 'ALREADY_BOUND');
});

test('DR04 an empty roster is never bound: no request, no beacon, no draw', () => {
  const h = roundHarness(MemoryRoundFreezeFixture);
  h.advance(2000);
  const freeze = h.fixture.freeze(h.freezeCommand()).freeze;
  assert.equal(freeze.evidence.roster.totalTickets, '0');
  expectError(() => bindFreeze({ state: openDrawScene(sceneConfig()), freeze, bindingTimestampSeconds: BIND_AT }), 'EMPTY_ROSTER');
});

test('DR05 the freeze record is validated, not trusted', () => {
  const { freeze, state } = frozenScene();
  const bad = patch => { const f = clone(freeze); patch(f); return f; };
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.realmId = 'another-realm'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.authority = 'caller-supplied'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.evidence.scope.scenarioId = 'other'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.evidence.ticketSetDigest = 'not-hex'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.evidence.roster.entries[1].firstTicket = '4'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { f.evidence.roster.totalTickets = '7'; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze: bad(f => { delete f.rootRevision; }), bindingTimestampSeconds: BIND_AT }), 'INVALID_FREEZE_RECORD');
  expectError(() => bindFreeze({ state, freeze, bindingTimestampSeconds: '1727521074' }), 'BEFORE_GENESIS');
  expectError(() => bindFreeze({ state, freeze, bindingTimestampSeconds: 12 }), 'INVALID_INPUT');
  expectError(() => bindFreeze({ state: { ...state, phase: 'bound' }, freeze, bindingTimestampSeconds: BIND_AT }), 'INVALID_STATE');
});

test('DR06 a beacon is accepted once for the bound round; the wrong round or a second signature is refused', () => {
  const { freeze, state } = frozenScene();
  const bound = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT }).state;
  expectError(() => receiveBeacon({ state, response: responseFor(1000) }), 'NOT_BOUND');
  expectError(() => receiveBeacon({ state: bound, response: responseFor(20567059) }), 'ROUND_MISMATCH');
  expectError(() => receiveBeacon({ state: bound, response: { round: 1000, signature: 'zz' } }), 'INVALID_INPUT');

  const received = receiveBeacon({ state: bound, response: responseFor(1000) });
  assert.equal(received.applied, true);
  assert.equal(received.state.phase, 'beacon-received');
  assert.equal(received.state.beacon.round, '1000');
  assert.equal(received.state.beacon.sigX, beaconFor(1000).sigX);
  assert.equal(received.state.beacon.sigY, beaconFor(1000).sigY);

  const repeat = receiveBeacon({ state: received.state, response: responseFor(1000) });
  assert.equal(repeat.applied, false);
  assert.deepEqual(repeat.state, received.state);

  const forged = { round: 1000, signature: responseFor(20567059).signature };
  expectError(() => receiveBeacon({ state: received.state, response: forged }), 'BEACON_CONFLICT');
});

test('DR07 the result is the sha256 randomness mapped through the approved mapper onto the frozen roster', () => {
  const { freeze, state } = frozenScene();
  const bound = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT }).state;
  expectError(() => fixResult({ state: bound }), 'BEACON_PENDING');
  const received = receiveBeacon({ state: bound, response: responseFor(1000) }).state;
  const fixed = fixResult({ state: received });
  assert.equal(fixed.applied, true);
  const result = fixed.state.result;
  assert.equal(fixed.state.phase, 'result-fixed');

  const vector = vectors.cases.find(c => c.round === 1000 && c.totalTickets === '6');
  assert.equal(result.randomness, vector.randomnessHex, 'sha256 of the 64-byte signature');
  assert.equal(result.outcome, 'mapped');
  assert.equal(result.ticketNumber, vector.ticketNumber, 'matches the independent vector');
  const mapping = mapRandomToTicket({ randomWidthBits: 256, randomValue: BigInt(`0x${result.randomness}`).toString(), totalTickets: '6' });
  assert.equal(result.ticketNumber, mapping.ticketNumber, 'matches the reviewed mapper');
  assert.equal(result.mappingAlgorithm, 'rejection-sampling-v1');
  assert.equal(result.randomWidthBits, 256);
  assert.equal(result.totalTickets, '6');
  assert.equal(result.targetRound, '1000');
  assert.equal(result.requestId, bound.request.requestId);
  assert.equal(result.assurance, 'beacon-accepted-as-supplied; on-chain verification is authoritative');
  assert.match(result.resultId, /^mock-result-[a-f0-9]{64}$/);
  assert.equal(result.resultId, `mock-result-${digest({ requestId: result.requestId, randomness: result.randomness, outcome: 'mapped', ticketNumber: result.ticketNumber }, 'play402-drand-draw-rehearsal-v1:')}`);

  const owner = freeze.evidence.roster.entries.find(e => BigInt(e.firstTicket) <= BigInt(result.ticketNumber) && BigInt(result.ticketNumber) <= BigInt(e.lastTicket));
  assert.deepEqual(result.ticket, { accountId: owner.accountId, transactionId: owner.transactionId, firstTicket: owner.firstTicket, lastTicket: owner.lastTicket });
  assert.ok(['alice', 'bob'].includes(result.ticket.accountId));

  const again = fixResult({ state: fixed.state });
  assert.equal(again.applied, false);
  assert.deepEqual(again.state, fixed.state);
  assertDeepFrozen(assert, fixed.state);
});

test('DR08 every real beacon fixes the ticket the shared vectors predict for a six-ticket roster', () => {
  for (const b of beacons.beacons) {
    const round = Number(b.round);
    if (round <= 20) continue; // cannot lead by the margin
    const { freeze, state } = frozenScene();
    const bindAt = String(BigInt(timeOf(String(round))) - 60n);
    const bound = bindFreeze({ state, freeze, bindingTimestampSeconds: bindAt }).state;
    assert.equal(bound.request.targetRound, String(round));
    const received = receiveBeacon({ state: bound, response: responseFor(round) }).state;
    const result = fixResult({ state: received }).state.result;
    const vector = vectors.cases.find(c => c.round === round && c.totalTickets === '6');
    assert.equal(result.randomness, vector.randomnessHex, `round ${round} randomness`);
    assert.equal(result.outcome, vector.outcome);
    assert.equal(result.ticketNumber, vector.ticketNumber, `round ${round} ticket`);
  }
});

test('DR09 an unmappable value is a final result, never a redraw', () => {
  // Round 2 also lands in the rejection zone but cannot be bound with a 20-round lead after genesis.
  const vector = vectors.cases.find(c => c.totalTickets === TWO_POW_255_PLUS_1 && c.outcome === 'unmappable' && c.round > 20);
  assert.ok(vector, 'fixture: some real beacon must land in the rejection zone for N = 2^255 + 1');
  const { freeze, state } = frozenScene();
  // A structurally valid record whose frozen roster is one enormous batch: the rehearsal validates
  // structure and contiguity, not ledger replay, which is the freeze fixture's job.
  const huge = clone(freeze);
  const hugeAmount = (BigInt(TWO_POW_255_PLUS_1) * BigInt(freeze.evidence.roster.unitPriceAtoms)).toString();
  huge.evidence.roster.totalTickets = TWO_POW_255_PLUS_1;
  huge.evidence.roster.totalAmountAtoms = hugeAmount;
  huge.evidence.roster.entries = [{ ...freeze.evidence.roster.entries[0], ticketCount: TWO_POW_255_PLUS_1, amountAtoms: hugeAmount, firstTicket: '1', lastTicket: TWO_POW_255_PLUS_1 }];
  const bindAt = String(BigInt(timeOf(String(vector.round))) - 60n);
  const bound = bindFreeze({ state, freeze: huge, bindingTimestampSeconds: bindAt }).state;
  const received = receiveBeacon({ state: bound, response: responseFor(vector.round) }).state;
  const fixed = fixResult({ state: received });
  assert.equal(fixed.state.result.outcome, 'unmappable');
  assert.equal(fixed.state.result.ticketNumber, null);
  assert.equal(fixed.state.result.ticket, null);
  assert.equal(fixed.state.result.randomness, vector.randomnessHex);
  assert.equal(fixed.state.phase, 'result-fixed');
  expectError(() => receiveBeacon({ state: fixed.state, response: responseFor(vector.round === 1000 ? 20567059 : 1000) }), 'ROUND_MISMATCH');
  assert.equal(fixResult({ state: fixed.state }).applied, false, 'no second draw');
});

test('DR10 inputs are copied, never mutated, and states round-trip as plain data', () => {
  const { freeze, state } = frozenScene();
  const input = { state, freeze, bindingTimestampSeconds: BIND_AT };
  const before = clone(input);
  const bound = bindFreeze(input).state;
  assert.deepEqual(input, before);
  const roundTripped = JSON.parse(JSON.stringify(bound));
  const received = receiveBeacon({ state: roundTripped, response: responseFor(1000) }).state;
  assert.equal(fixResult({ state: JSON.parse(JSON.stringify(received)) }).state.result.outcome, 'mapped');
  expectError(() => receiveBeacon({ state: { ...bound, request: { ...bound.request, targetRound: '1001' } }, response: responseFor(1000) }), 'INVALID_STATE');
});
