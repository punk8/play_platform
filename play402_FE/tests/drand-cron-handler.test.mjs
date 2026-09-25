import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { timeOf } from '../src/adapters/drand-round-planner/index.ts';
import { handleBeaconCron, DrandCronHandlerError } from '../src/adapters/drand-cron-handler/index.ts';
import { clone } from './round-freeze-fixtures.mjs';

const beacons = JSON.parse(await readFile(new URL('../../x402/test/fixtures/drand-evmnet-beacons.json', import.meta.url), 'utf8'));
const beaconFor = round => beacons.beacons.find(b => Number(b.round) === round);
const responseFor = round => {
  const b = beaconFor(round);
  return { round, signature: BigInt(b.sigX).toString(16).padStart(64, '0') + BigInt(b.sigY).toString(16).padStart(64, '0') };
};
const SECRET = 'cron-secret-'.padEnd(48, 'k');
const AUTH = `Bearer ${SECRET}`;
const TX_HASH = `0x${'22'.repeat(32)}`;
const key = byte => `0x${byte.repeat(32)}`;
const TARGET_1000 = timeOf('1000');
const bindingOf = (round, byte, fulfilled = false) => ({ roundKey: key(byte), targetRound: String(round), fulfilled });

const poison = new Proxy({}, {
  get() { throw new Error('the handler inspected an injected error'); },
  has() { throw new Error('the handler inspected an injected error'); },
  ownKeys() { throw new Error('the handler inspected an injected error'); },
  getOwnPropertyDescriptor() { throw new Error('the handler inspected an injected error'); },
});

function harness(pending, overrides = {}) {
  const calls = { listPending: 0, transport: [], submit: [] };
  const deps = {
    secret: SECRET,
    listPending: async () => { calls.listPending++; return typeof pending === 'function' ? pending() : clone(pending); },
    transport: async round => { calls.transport.push(round); return responseFor(Number(round)); },
    submit: async request => { calls.submit.push(clone(request)); return TX_HASH; },
    ...overrides,
  };
  return { calls, deps };
}

function expectConfigError(deps) {
  return assert.rejects(handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps), error => {
    assert.ok(error instanceof DrandCronHandlerError, `expected DrandCronHandlerError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, 'INVALID_CONFIG');
    return true;
  });
}

test('CH01 the shared secret and the dependencies are validated before anything runs', async () => {
  const { calls, deps } = harness([bindingOf(1000, 'aa')]);
  for (const secret of ['x'.repeat(31), 'x'.repeat(257), `${'x'.repeat(40)} `, 'x'.repeat(20) + 'é'.repeat(20), 42, null, undefined]) {
    await expectConfigError({ ...deps, secret });
  }
  for (const bad of [
    { ...deps, listPending: null }, { ...deps, transport: 'https://api.drand.sh' }, { ...deps, submit: undefined },
    { ...deps, extra: 1 }, { secret: SECRET }, null, undefined,
  ]) await expectConfigError(bad);
  assert.equal(calls.listPending, 0);
});

test('CH02 an unauthorized request learns nothing and triggers nothing', async () => {
  const { calls, deps } = harness([bindingOf(1000, 'aa')]);
  for (const authorization of [undefined, null, '', 'Bearer', 'Bearer ', `bearer ${SECRET}`, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, ` ${AUTH}`, `Basic ${SECRET}`, SECRET, 12]) {
    const result = await handleBeaconCron({ authorization, nowSeconds: TARGET_1000 }, deps);
    assert.deepEqual(result, { ok: false, status: 'unauthorized' });
    assert.ok(Object.isFrozen(result));
  }
  // Authorization is checked before the rest of the input.
  assert.deepEqual(await handleBeaconCron({ authorization: 'Bearer nope', nowSeconds: 'garbage' }, deps), { ok: false, status: 'unauthorized' });
  assert.deepEqual(await handleBeaconCron({ authorization: 'Bearer nope' }, deps), { ok: false, status: 'unauthorized' });
  assert.equal(calls.listPending, 0);
  assert.equal(calls.transport.length + calls.submit.length, 0);
  // With a good secret the rest of the input is exact.
  await assert.rejects(handleBeaconCron({ authorization: AUTH, nowSeconds: 'garbage' }, deps), error => error instanceof DrandCronHandlerError && error.code === 'INVALID_INPUT');
  await assert.rejects(handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000, extra: 1 }, deps), error => error instanceof DrandCronHandlerError && error.code === 'INVALID_INPUT');
  assert.deepEqual(await handleBeaconCron(null, deps), { ok: false, status: 'unauthorized' }, 'no input at all is simply unauthorized');
  assert.equal(calls.listPending, 0);
});

test('CH03 nothing pending, or nothing due, is idle', async () => {
  const empty = harness([]);
  assert.deepEqual(await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, empty.deps), { ok: true, status: 'idle', pending: 0 });
  const quiet = harness([bindingOf(1001, 'aa'), bindingOf(1000, 'bb', true), bindingOf(20567059, 'cc')]);
  assert.deepEqual(await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, quiet.deps), { ok: true, status: 'idle', pending: 3 });
  assert.equal(quiet.calls.listPending, 1);
  assert.equal(quiet.calls.transport.length + quiet.calls.submit.length, 0);
});

test('CH04 exactly the first due, unfulfilled binding is stepped; the others are left for the next tick', async () => {
  const { calls, deps } = harness([bindingOf(1001, 'aa'), bindingOf(1000, 'bb', true), bindingOf(1000, 'cc'), bindingOf(2, 'dd')]);
  const result = await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps);
  assert.deepEqual(result, {
    ok: true, status: 'stepped', roundKey: key('cc'),
    step: { status: 'submitted', reason: 'fulfilment-submitted', fetches: 1, submits: 1, txHash: TX_HASH },
  });
  assert.deepEqual(calls.transport, ['1000']);
  assert.deepEqual(calls.submit, [{ roundKey: key('cc'), targetRound: '1000', signature: [beaconFor(1000).sigX, beaconFor(1000).sigY] }]);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.step));
  // The handler keeps no memory: the same pending list steps the same binding again.
  await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps);
  assert.deepEqual(calls.transport, ['1000', '1000']);
});

test('CH05 a pending list that is not a list of bindings, or too long, or that fails, stops the tick without fetching', async () => {
  for (const pending of [null, 'x', {}, [null], [{ ...bindingOf(1000, 'aa'), extra: 1 }], [bindingOf(1000, 'aa'), 5], Array.from({ length: 101 }, (_, i) => bindingOf(1000 + i, 'aa'))]) {
    const { calls, deps } = harness(pending);
    assert.deepEqual(await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps), { ok: false, status: 'invalid-pending' });
    assert.equal(calls.transport.length + calls.submit.length, 0);
  }
  const hundred = harness(Array.from({ length: 100 }, (_, i) => bindingOf(1001 + i, 'aa')));
  assert.deepEqual(await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, hundred.deps), { ok: true, status: 'idle', pending: 100 });
  for (const listPending of [async () => { throw poison; }, () => { throw poison; }, () => Promise.reject(poison)]) {
    const { calls, deps } = harness([], { listPending });
    const result = await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps);
    assert.deepEqual(result, { ok: false, status: 'pending-failed' });
    assert.doesNotThrow(() => JSON.stringify(result));
    assert.equal(calls.transport.length + calls.submit.length, 0);
  }
});

test('CH06 a failing step is reported inside the tick and never retried within it', async () => {
  const { calls, deps } = harness([bindingOf(1000, 'aa'), bindingOf(1000, 'bb')], { transport: async () => { throw poison; } });
  const result = await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps);
  assert.deepEqual(result, { ok: true, status: 'stepped', roundKey: key('aa'), step: { status: 'failed', reason: 'transport-failed', fetches: 1, submits: 0, txHash: null } });
  assert.equal(calls.submit.length, 0);
  assert.equal(calls.listPending, 1);
});

test('CH07 the secret never appears in a result and wrong secrets of any length are rejected alike', async () => {
  const { deps } = harness([bindingOf(1000, 'aa')]);
  for (const wrong of ['a', 'a'.repeat(48), SECRET.slice(1), `${SECRET}${SECRET}`, SECRET.toUpperCase()]) {
    assert.deepEqual(await handleBeaconCron({ authorization: `Bearer ${wrong}`, nowSeconds: TARGET_1000 }, deps), { ok: false, status: 'unauthorized' });
  }
  const ok = await handleBeaconCron({ authorization: AUTH, nowSeconds: TARGET_1000 }, deps);
  assert.equal(ok.status, 'stepped');
  assert.doesNotMatch(JSON.stringify(ok), new RegExp(SECRET));
});
