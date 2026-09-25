import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { timeOf } from '../src/adapters/drand-round-planner/index.ts';
import { runFulfilmentStep, dueAtSeconds, DrandFulfilmentStepError } from '../src/adapters/drand-fulfilment-step/index.ts';
import { clone } from './round-freeze-fixtures.mjs';

const beacons = JSON.parse(await readFile(new URL('../../x402/test/fixtures/drand-evmnet-beacons.json', import.meta.url), 'utf8'));
const beaconFor = round => beacons.beacons.find(b => Number(b.round) === round);
const responseFor = round => {
  const b = beaconFor(round);
  return { round, signature: BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0') };
};
const ROUND_KEY = `0x${'ab'.repeat(32)}`;
const TX_HASH = `0x${'11'.repeat(32)}`;
const TARGET_TIME = timeOf('1000');
const before = seconds => String(BigInt(seconds) - 1n);
const binding = (overrides = {}) => ({ roundKey: ROUND_KEY, targetRound: '1000', fulfilled: false, ...overrides });

const poison = new Proxy({}, {
  get() { throw new Error('the step inspected an injected error'); },
  has() { throw new Error('the step inspected an injected error'); },
  ownKeys() { throw new Error('the step inspected an injected error'); },
  getOwnPropertyDescriptor() { throw new Error('the step inspected an injected error'); },
});

function recording(respond) {
  const calls = [];
  const fn = async (...args) => { calls.push(clone(args)); return respond(...args); };
  return { calls, fn };
}
function deps(transportRespond = round => responseFor(Number(round)), submitRespond = () => TX_HASH) {
  const transport = recording(transportRespond);
  const submit = recording(submitRespond);
  return { transport, submit, injected: { transport: transport.fn, submit: submit.fn } };
}

async function expectRejection(promise, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof DrandFulfilmentStepError, `expected DrandFulfilmentStepError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('FS01 a fulfilled binding is done: nothing is fetched or submitted', async () => {
  const d = deps();
  const run = await runFulfilmentStep({ binding: binding({ fulfilled: true }), nowSeconds: TARGET_TIME }, d.injected);
  assert.deepEqual(run, { status: 'done', reason: 'already-fulfilled', fetches: 0, submits: 0, txHash: null });
  assert.equal(d.transport.calls.length + d.submit.calls.length, 0);
  assert.ok(Object.isFrozen(run));
});

test('FS02 before the target time nothing is fetched', async () => {
  const d = deps();
  const run = await runFulfilmentStep({ binding: binding(), nowSeconds: before(TARGET_TIME) }, d.injected);
  assert.deepEqual(run, { status: 'not-due', reason: 'target-not-due', fetches: 0, submits: 0, txHash: null });
  assert.equal(d.transport.calls.length + d.submit.calls.length, 0);
  assert.equal(dueAtSeconds('1000'), TARGET_TIME);
});

test('FS03 once due: one fetch of the bound round, validation, one submission with the split signature', async () => {
  const d = deps();
  const run = await runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, d.injected);
  assert.deepEqual(run, { status: 'submitted', reason: 'fulfilment-submitted', fetches: 1, submits: 1, txHash: TX_HASH });
  assert.deepEqual(d.transport.calls, [['1000']]);
  assert.deepEqual(d.submit.calls, [[{ roundKey: ROUND_KEY, targetRound: '1000', signature: [beaconFor(1000).sigX, beaconFor(1000).sigY] }]]);
  assert.ok(Object.isFrozen(run));
  // Much later the step still asks for the bound round, never for "latest".
  const late = deps();
  await runFulfilmentStep({ binding: binding(), nowSeconds: String(BigInt(TARGET_TIME) + 1000000n) }, late.injected);
  assert.deepEqual(late.transport.calls, [['1000']]);
});

test('FS04 a failing transport is reported without inspection; nothing is submitted', async () => {
  for (const transport of [async () => { throw poison; }, () => { throw poison; }, () => Promise.reject(poison)]) {
    const submit = recording(() => TX_HASH);
    const run = await runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, { transport, submit: submit.fn });
    assert.deepEqual(run, { status: 'failed', reason: 'transport-failed', fetches: 1, submits: 0, txHash: null });
    assert.equal(submit.calls.length, 0);
    assert.doesNotThrow(() => JSON.stringify(run));
  }
});

test('FS05 an invalid or mismatched response is never submitted', async () => {
  // An accessor is never read: the validation copies data by descriptor, so a value-level trap stays silent.
  const trap = { round: 1000, get signature() { throw new Error('the step read the response'); } };
  const answers = [responseFor(20567059), {}, null, 'beacon', { round: 1000, signature: 'zz' }, undefined, { ...responseFor(1000), extra: 1 }, trap];
  for (const answer of answers) {
    const d = deps(() => answer);
    const run = await runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, d.injected);
    assert.deepEqual(run, { status: 'failed', reason: 'invalid-response', fetches: 1, submits: 0, txHash: null });
    assert.equal(d.submit.calls.length, 0);
  }
});

test('FS06 a failing submitter is reported without inspection', async () => {
  for (const submit of [async () => { throw poison; }, () => { throw poison; }, () => Promise.reject(poison)]) {
    const transport = recording(round => responseFor(Number(round)));
    const run = await runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, { transport: transport.fn, submit });
    assert.deepEqual(run, { status: 'failed', reason: 'submit-failed', fetches: 1, submits: 1, txHash: null });
    assert.equal(transport.calls.length, 1);
  }
});

test('FS07 a receipt that is not a transaction hash is reported as invalid', async () => {
  for (const receipt of ['abc', 123, null, undefined, `0x${'GG'.repeat(32)}`, `0x${'ab'.repeat(31)}`, `0x${'AB'.repeat(32)}`, { hash: TX_HASH }, TX_HASH.slice(2)]) {
    const d = deps(undefined, () => receipt);
    const run = await runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, d.injected);
    assert.deepEqual(run, { status: 'failed', reason: 'invalid-receipt', fetches: 1, submits: 1, txHash: null });
  }
});

test('FS08 the input shape is exact; nothing is called for a malformed input', async () => {
  const d = deps();
  const bad = [
    { binding: binding() },
    { binding: binding(), nowSeconds: TARGET_TIME, extra: 1 },
    { binding: { ...binding(), extra: 1 }, nowSeconds: TARGET_TIME },
    { binding: binding({ roundKey: `0x${'ab'.repeat(31)}` }), nowSeconds: TARGET_TIME },
    { binding: binding({ roundKey: `0x${'AB'.repeat(32)}` }), nowSeconds: TARGET_TIME },
    { binding: binding({ roundKey: 'ab'.repeat(32) }), nowSeconds: TARGET_TIME },
    { binding: binding({ targetRound: '0' }), nowSeconds: TARGET_TIME },
    { binding: binding({ targetRound: '01000' }), nowSeconds: TARGET_TIME },
    { binding: binding({ targetRound: 1000 }), nowSeconds: TARGET_TIME },
    { binding: binding({ fulfilled: 'no' }), nowSeconds: TARGET_TIME },
    { binding: binding(), nowSeconds: Number(TARGET_TIME) },
    { binding: binding(), nowSeconds: `0${TARGET_TIME}` },
    { binding: null, nowSeconds: TARGET_TIME },
    null,
  ];
  for (const input of bad) await expectRejection(runFulfilmentStep(input, d.injected), 'INVALID_INPUT');
  assert.equal(d.transport.calls.length + d.submit.calls.length, 0);
});

test('FS09 both dependencies must be functions and nothing else is accepted', async () => {
  const d = deps();
  for (const injected of [
    { transport: d.injected.transport }, { submit: d.injected.submit }, { ...d.injected, extra: 1 },
    { transport: 'https://api.drand.sh', submit: d.injected.submit }, { transport: d.injected.transport, submit: null }, null, undefined,
  ]) await expectRejection(runFulfilmentStep({ binding: binding(), nowSeconds: TARGET_TIME }, injected), 'INVALID_INPUT');
  assert.equal(d.transport.calls.length + d.submit.calls.length, 0);
});

test('FS10 every real beacon is submitted as the same field elements the contract tests use', async () => {
  for (const b of beacons.beacons) {
    const round = Number(b.round);
    const d = deps();
    const run = await runFulfilmentStep({ binding: binding({ targetRound: String(round) }), nowSeconds: timeOf(String(round)) }, d.injected);
    assert.equal(run.status, 'submitted', `round ${round}`);
    assert.deepEqual(d.submit.calls[0][0].signature, [b.sigX, b.sigY], `round ${round} signature words`);
    assert.equal(d.submit.calls[0][0].targetRound, String(round));
  }
});
