import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { MemoryRoundFreezeFixture } from '../src/adapters/round-freeze-fixture/index.ts';
import { timeOf } from '../src/adapters/drand-round-planner/index.ts';
import { openDrawScene, bindFreeze, receiveBeacon, fixResult, DrandDrawRehearsalError } from '../src/adapters/drand-draw-rehearsal/index.ts';
import { runBeaconTask, DrandBeaconTaskError } from '../src/adapters/drand-beacon-task/index.ts';
import { threeBatchRound, clone, assertDeepFrozen } from './round-freeze-fixtures.mjs';

const beacons = JSON.parse(await readFile(new URL('../../x402/test/fixtures/drand-evmnet-beacons.json', import.meta.url), 'utf8'));
const CHAIN_HASH = '04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3';
const config = Object.freeze({
  sceneId: 'draw-task-scene',
  realmId: 'round-freeze-realm',
  scope: { mode: 'local-mock', environmentId: 'unit-tests', schemaVersion: 1, scenarioId: 'round-freeze-fixture', scenarioRevision: 0 },
  source: { beaconId: 'evmnet', chainHash: CHAIN_HASH, scheme: 'bls-bn254-unchained-on-g1', genesisTime: 1727521075, period: 3 },
  mapping: { algorithm: 'rejection-sampling-v1', randomWidthBits: 256 },
  marginRounds: 20,
  failurePolicy: 'unmappable-final-no-redraw',
  rulesVersion: 'playpot-v1.3-20260909',
});
const beaconFor = round => beacons.beacons.find(b => Number(b.round) === round);
const responseFor = round => {
  const b = beaconFor(round);
  return { round, signature: BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0') };
};
const TARGET_TIME = timeOf('1000');
const BIND_AT = String(BigInt(TARGET_TIME) - 60n);
const before = seconds => String(BigInt(seconds) - 1n);

function boundScene() {
  const h = threeBatchRound(MemoryRoundFreezeFixture);
  const freeze = h.fixture.freeze(h.freezeCommand()).freeze;
  return bindFreeze({ state: openDrawScene(config), freeze, bindingTimestampSeconds: BIND_AT }).state;
}

/** A transport that records how it was called; the default answers with the real beacon for the round. */
function recordingTransport(respond = round => responseFor(Number(round))) {
  const calls = [];
  const transport = async (...args) => {
    calls.push(clone(args));
    return respond(...args);
  };
  return { calls, transport };
}

/** Any read of the thrown value throws, so a task that inspects or echoes it fails loudly. */
const poison = new Proxy({}, {
  get() { throw new Error('the task inspected a transport error'); },
  has() { throw new Error('the task inspected a transport error'); },
  ownKeys() { throw new Error('the task inspected a transport error'); },
  getOwnPropertyDescriptor() { throw new Error('the task inspected a transport error'); },
});

async function expectRejection(promise, Constructor, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof Constructor, `expected ${Constructor.name}, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('DT01 an open scene has nothing to fetch', async () => {
  const state = openDrawScene(config);
  const { calls, transport } = recordingTransport();
  const run = await runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport);
  assert.deepEqual(run, { status: 'idle', reason: 'scene-not-bound', fetches: 0, state });
  assert.equal(calls.length, 0);
  assertDeepFrozen(assert, run);
});

test('DT02 before the target time the task neither fetches nor changes anything', async () => {
  const state = boundScene();
  const { calls, transport } = recordingTransport();
  const run = await runBeaconTask({ state, nowSeconds: before(TARGET_TIME) }, transport);
  assert.deepEqual(run, { status: 'not-due', reason: 'target-not-due', fetches: 0, state });
  assert.equal(calls.length, 0);
});

test('DT03 once due, the task fetches the bound round exactly once and records the beacon', async () => {
  const state = boundScene();
  const { calls, transport } = recordingTransport();
  const run = await runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport);
  assert.equal(run.status, 'recorded');
  assert.equal(run.reason, 'beacon-recorded');
  assert.equal(run.fetches, 1);
  assert.deepEqual(calls, [['1000']]);
  assert.equal(run.state.phase, 'beacon-received');
  assert.deepEqual(run.state.beacon, { round: '1000', sigX: beaconFor(1000).sigX, sigY: beaconFor(1000).sigY });
  assert.equal(run.state.result, null, 'one transition per call: the result is not fixed in the same call');
  assert.deepEqual(run.state.request, state.request);
  assertDeepFrozen(assert, run);

  // Long after the target the task still asks for the bound round, never for "latest".
  const late = recordingTransport();
  const lateRun = await runBeaconTask({ state, nowSeconds: String(BigInt(TARGET_TIME) + 1000000n) }, late.transport);
  assert.deepEqual(late.calls, [['1000']]);
  assert.deepEqual(lateRun.state, run.state);
});

test('DT04 a failing transport leaves the scene unchanged and its error is neither inspected nor echoed', async () => {
  const state = boundScene();
  for (const transport of [async () => { throw poison; }, () => { throw poison; }, () => Promise.reject(poison)]) {
    const run = await runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport);
    assert.equal(run.status, 'failed');
    assert.equal(run.reason, 'transport-failed');
    assert.equal(run.fetches, 1);
    assert.deepEqual(run.state, state);
    assert.deepEqual(Object.keys(run).sort(), ['fetches', 'reason', 'state', 'status']);
    assert.doesNotThrow(() => JSON.stringify(run));
  }
});

test('DT05 an invalid or mismatched response is a failed fetch, not a recorded beacon', async () => {
  const state = boundScene();
  const answers = [responseFor(20567059), {}, null, 'beacon', { round: 1000, signature: 'zz' }, undefined, { round: 1000, signature: responseFor(1000).signature, extra: 1 }];
  for (const answer of answers) {
    const { calls, transport } = recordingTransport(() => answer);
    const run = await runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport);
    assert.equal(run.status, 'failed', `answer ${JSON.stringify(answer)}`);
    assert.equal(run.reason, 'invalid-response');
    assert.equal(run.fetches, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(run.state, state);
  }
});

test('DT06 with a beacon recorded the task fixes the result without fetching', async () => {
  const received = receiveBeacon({ state: boundScene(), response: responseFor(1000) }).state;
  const { calls, transport } = recordingTransport();
  const run = await runBeaconTask({ state: received, nowSeconds: TARGET_TIME }, transport);
  assert.equal(run.status, 'fixed');
  assert.equal(run.reason, 'result-fixed');
  assert.equal(run.fetches, 0);
  assert.equal(calls.length, 0);
  assert.equal(run.state.phase, 'result-fixed');
  assert.equal(run.state.result.ticketNumber, '1');
  assert.deepEqual(run.state, fixResult({ state: received }).state, 'the same result the direct path fixes');
});

test('DT07 with a result fixed the task is done and touches nothing', async () => {
  const fixed = fixResult({ state: receiveBeacon({ state: boundScene(), response: responseFor(1000) }).state }).state;
  const { calls, transport } = recordingTransport();
  const run = await runBeaconTask({ state: fixed, nowSeconds: before(TARGET_TIME) }, transport);
  assert.deepEqual(run, { status: 'done', reason: 'result-already-fixed', fetches: 0, state: fixed });
  assert.equal(calls.length, 0);
});

test('DT08 the transport receives exactly one argument, the decimal target round, and the clock is a canonical decimal', async () => {
  const state = boundScene();
  const { calls, transport } = recordingTransport();
  await runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1);
  assert.equal(calls[0][0], state.request.targetRound);
  assert.equal(typeof calls[0][0], 'string');

  const untouched = recordingTransport();
  for (const nowSeconds of [Number(TARGET_TIME), `0${TARGET_TIME}`, '-1', '', '1.5', null]) {
    await expectRejection(runBeaconTask({ state, nowSeconds }, untouched.transport), DrandBeaconTaskError, 'INVALID_INPUT');
  }
  await expectRejection(runBeaconTask({ state, nowSeconds: TARGET_TIME, extra: 1 }, untouched.transport), DrandBeaconTaskError, 'INVALID_INPUT');
  await expectRejection(runBeaconTask({ state }, untouched.transport), DrandBeaconTaskError, 'INVALID_INPUT');
  await expectRejection(runBeaconTask(null, untouched.transport), DrandBeaconTaskError, 'INVALID_INPUT');
  assert.equal(untouched.calls.length, 0);
});

test('DT09 a transport that is not a function, or a state that is not a scene, is refused before any fetch', async () => {
  const state = boundScene();
  for (const transport of [undefined, null, 'https://api.drand.sh', { fetch: () => responseFor(1000) }]) {
    await expectRejection(runBeaconTask({ state, nowSeconds: TARGET_TIME }, transport), DrandBeaconTaskError, 'INVALID_INPUT');
  }
  const { calls, transport } = recordingTransport();
  await expectRejection(runBeaconTask({ state: {}, nowSeconds: TARGET_TIME }, transport), DrandDrawRehearsalError, 'INVALID_STATE');
  const tampered = { ...state, request: { ...state.request, targetRound: '999' } };
  await expectRejection(runBeaconTask({ state: tampered, nowSeconds: TARGET_TIME }, transport), DrandDrawRehearsalError, 'INVALID_STATE');
  assert.equal(calls.length, 0);
});

test('DT10 end to end: freeze, bind, wait, fetch once, fix, done', async () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture);
  const freeze = h.fixture.freeze(h.freezeCommand()).freeze;
  assert.equal(freeze.evidence.roster.totalTickets, '6');
  const { calls, transport } = recordingTransport();
  const trail = [];
  let state = openDrawScene(config);
  const step = async nowSeconds => {
    const input = { state, nowSeconds };
    const snapshot = clone(input);
    const run = await runBeaconTask(input, transport);
    assert.deepEqual(input, snapshot, 'inputs are never mutated');
    assertDeepFrozen(assert, run);
    trail.push([run.status, run.reason, run.fetches]);
    state = run.state;
    return run;
  };
  await step(BIND_AT);
  state = bindFreeze({ state, freeze, bindingTimestampSeconds: BIND_AT }).state;
  await step(before(TARGET_TIME));
  await step(TARGET_TIME);
  await step(TARGET_TIME);
  await step(String(BigInt(TARGET_TIME) + 3n));
  assert.deepEqual(trail, [
    ['idle', 'scene-not-bound', 0],
    ['not-due', 'target-not-due', 0],
    ['recorded', 'beacon-recorded', 1],
    ['fixed', 'result-fixed', 0],
    ['done', 'result-already-fixed', 0],
  ]);
  assert.deepEqual(calls, [['1000']]);
  const result = state.result;
  assert.equal(result.outcome, 'mapped');
  assert.ok(BigInt(result.ticketNumber) >= 1n && BigInt(result.ticketNumber) <= 6n);
  assert.equal(result.ticketNumber, '1');
  assert.deepEqual(result.ticket, {
    accountId: 'alice', transactionId: freeze.evidence.roster.entries[0].transactionId, firstTicket: '1', lastTicket: '2',
  });
  assert.equal(result.assurance, 'beacon-accepted-as-supplied; on-chain verification is authoritative');
  assert.equal(state.freeze.freezeId, freeze.freezeId);
  assert.equal(h.fixture.inspect().participation.round.totalTickets, '6', 'the freeze fixture is untouched by the draw');
});
