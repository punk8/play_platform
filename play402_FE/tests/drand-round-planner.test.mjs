import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { roundAt, timeOf, planTarget, validateBeaconResponse, DrandPlannerError } from '../src/adapters/drand-round-planner/index.ts';

const vectors = JSON.parse(await readFile(new URL('./drand-round-vectors.json', import.meta.url), 'utf8'));
const beacons = JSON.parse(await readFile(new URL('../../x402/test/fixtures/drand-evmnet-beacons.json', import.meta.url), 'utf8'));
const GENESIS = 1727521075n;
const PERIOD = 3n;

function expectError(operation, code = 'INVALID_PLANNER_INPUT') {
  assert.throws(operation, error => {
    assert.ok(error instanceof DrandPlannerError);
    assert.equal(error.name, 'DrandPlannerError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected field: ${String(key)}`);
    }
    return true;
  });
}

test('DP01 chain constants match the shared vector file and the real fixture', () => {
  assert.equal(vectors.genesisTime, Number(GENESIS));
  assert.equal(vectors.period, Number(PERIOD));
  assert.equal(beacons.genesisTime, Number(GENESIS));
  assert.equal(beacons.period, Number(PERIOD));
  assert.equal(beacons.scheme, 'bls-bn254-unchained-on-g1');
});

test('DP02 roundAt matches every independent vector, including the genesis boundary', () => {
  for (const c of vectors.roundAt) {
    assert.equal(roundAt(String(c.timestamp)), String(c.round), `roundAt(${c.timestamp})`);
  }
  assert.equal(roundAt('0'), '0');
  assert.equal(roundAt(String(GENESIS - 1n)), '0');
  assert.equal(roundAt(String(GENESIS)), '1');
  assert.equal(roundAt(String(GENESIS + PERIOD - 1n)), '1');
  assert.equal(roundAt(String(GENESIS + PERIOD)), '2');
});

test('DP03 timeOf matches every vector and inverts roundAt', () => {
  for (const c of vectors.timeOf) {
    assert.equal(timeOf(String(c.round)), String(c.timestamp), `timeOf(${c.round})`);
    assert.equal(roundAt(timeOf(String(c.round))), String(c.round));
    assert.equal(roundAt(String(BigInt(c.timestamp) + PERIOD - 1n)), String(c.round));
    assert.equal(roundAt(String(BigInt(c.timestamp) + PERIOD)), String(BigInt(c.round) + 1n));
  }
  expectError(() => timeOf('0'));
});

test('DP04 planTarget reproduces every independent plan vector', () => {
  for (const c of vectors.plan) {
    const plan = planTarget({ freezeTimestampSeconds: String(c.freezeTimestamp), marginRounds: c.marginRounds });
    assert.equal(plan.currentRound, String(c.currentRound), `current @${c.freezeTimestamp}`);
    assert.equal(plan.targetRound, String(c.targetRound), `target @${c.freezeTimestamp}+${c.marginRounds}`);
    assert.equal(plan.targetTime, String(c.targetTime));
    assert.ok(BigInt(plan.targetTime) > BigInt(c.freezeTimestamp), 'the target always lies in the future');
    assert.ok(Object.isFrozen(plan));
  }
});

test('DP05 the target leads the freeze clock by exactly the margin and never less', () => {
  const freeze = timeOf('1000');
  const plan = planTarget({ freezeTimestampSeconds: freeze, marginRounds: 20 });
  assert.equal(plan.currentRound, '1000');
  assert.equal(plan.targetRound, '1020');
  // One second before round 1000 starts, the current round is 999 and the target moves back with it.
  const earlier = planTarget({ freezeTimestampSeconds: String(BigInt(freeze) - 1n), marginRounds: 20 });
  assert.equal(earlier.currentRound, '999');
  assert.equal(earlier.targetRound, '1019');
  expectError(() => planTarget({ freezeTimestampSeconds: freeze, marginRounds: 0 }));
  expectError(() => planTarget({ freezeTimestampSeconds: String(GENESIS - 1n), marginRounds: 20 }), 'BEFORE_GENESIS');
});

test('DP06 validateBeaconResponse accepts every real beacon and normalises it', () => {
  for (const b of beacons.beacons) {
    const sigHex = BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0');
    const out = validateBeaconResponse({ round: Number(b.round), signature: sigHex }, String(b.round));
    assert.equal(out.round, String(b.round));
    assert.equal(out.sigX, String(b.sigX));
    assert.equal(out.sigY, String(b.sigY));
    assert.ok(Object.isFrozen(out));
  }
});

test('DP07 validateBeaconResponse refuses the wrong round and malformed signatures', () => {
  const b = beacons.beacons[2];
  const sigHex = BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0');
  expectError(() => validateBeaconResponse({ round: Number(b.round) + 1, signature: sigHex }, String(b.round)), 'ROUND_MISMATCH');
  expectError(() => validateBeaconResponse({ round: Number(b.round), signature: sigHex }, String(Number(b.round) - 1)), 'ROUND_MISMATCH');
  for (const bad of [sigHex.slice(1), sigHex + '0', sigHex.toUpperCase().replace(/^./, 'G'), '', 12, null, sigHex.replace(/^../, '0x')]) {
    expectError(() => validateBeaconResponse({ round: Number(b.round), signature: bad }, String(b.round)));
  }
  expectError(() => validateBeaconResponse({ round: Number(b.round), signature: sigHex, randomness: 'x' }, String(b.round)));
  expectError(() => validateBeaconResponse({ round: String(b.round), signature: sigHex }, String(b.round)));
  expectError(() => validateBeaconResponse(null, String(b.round)));
  expectError(() => validateBeaconResponse({ round: Number(b.round), signature: sigHex }, 'nope'));
});

test('DP08 inputs are strings or safe integers only; nothing is mutated or echoed', () => {
  for (const bad of ['', '01', '-1', '1.5', 1.5, NaN, null, undefined, {}, [], 1n]) {
    expectError(() => roundAt(bad));
  }
  const input = { freezeTimestampSeconds: '1727521075', marginRounds: 5 };
  const copy = { ...input };
  planTarget(input);
  assert.deepEqual(input, copy);
});
