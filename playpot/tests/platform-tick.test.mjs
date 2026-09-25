import test from 'node:test';
import assert from 'node:assert/strict';
import { handleIndexTick } from '../src/lib/platform/tick.ts';

const secret = 'k1-6-secret-with-thirty-two-plus-characters-0123456789';

test('PT01 authorization comes first: an unauthorized caller learns nothing and the step never runs', async () => {
  let runs = 0;
  const run = async () => { runs++; return { ok: true, status: 'idle' }; };
  for (const authorization of [undefined, '', 'Bearer', `Bearer ${secret}x`, `bearer ${secret}`, 'Basic abc', 42]) {
    assert.deepEqual(await handleIndexTick({ authorization }, { secret, run }), { ok: false, status: 'unauthorized' });
  }
  assert.equal(runs, 0);
});

test('PT02 an authorized tick runs exactly one step and returns its outcome', async () => {
  const outcomes = [];
  const run = async () => { const outcome = { ok: true, status: 'advanced', from: 1, to: 5 }; outcomes.push(outcome); return outcome; };
  const result = await handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, run });
  assert.deepEqual(result, { ok: true, status: 'stepped', step: { ok: true, status: 'advanced', from: 1, to: 5 } });
  assert.equal(outcomes.length, 1);
  assert.ok(Object.isFrozen(result));
});

test('PT03 a weak secret is a configuration error and a throwing step is reported, not thrown', async () => {
  await assert.rejects(() => handleIndexTick({ authorization: 'Bearer short' }, { secret: 'short', run: async () => ({}) }), /configuration/i);
  await assert.rejects(() => handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, run: 'not a function' }), /configuration/i);
  const failed = await handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, run: async () => { throw new Error('boom'); } });
  assert.deepEqual(failed, { ok: false, status: 'step-failed' });
});

test('PT04 a step that reports ok:false is a failing tick, not a healthy no-op', async () => {
  for (const reported of [{ ok: false, status: 'unconfigured' }, { ok: false, status: 'source-failed' }, { ok: false, status: 'store-failed' }]) {
    const outcome = await handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, run: async () => reported });
    assert.deepEqual(outcome, { ok: false, status: 'step-reported-failure', step: reported });
  }
  const idle = await handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, run: async () => ({ ok: true, status: 'idle' }) });
  assert.equal(idle.ok, true);
});

test('PT05 the platform secret and a scheduler secret are both accepted; neither can be weak or mixed with the single form', async () => {
  const cron = 'vercel-cron-secret-also-thirty-two-characters-long-xyz';
  let runs = 0;
  const run = async () => { runs++; return { ok: true, status: 'idle' }; };
  for (const presented of [secret, cron]) {
    const outcome = await handleIndexTick({ authorization: `Bearer ${presented}` }, { secrets: [secret, cron], run });
    assert.equal(outcome.ok, true, presented);
  }
  assert.equal(runs, 2);
  assert.deepEqual(await handleIndexTick({ authorization: `Bearer ${cron}x` }, { secrets: [secret, cron], run }), { ok: false, status: 'unauthorized' });
  await assert.rejects(() => handleIndexTick({ authorization: `Bearer ${secret}` }, { secrets: [secret, 'short'], run }), /configuration/i);
  await assert.rejects(() => handleIndexTick({ authorization: `Bearer ${secret}` }, { secrets: [], run }), /configuration/i);
  await assert.rejects(() => handleIndexTick({ authorization: `Bearer ${secret}` }, { secret, secrets: [secret], run }), /configuration/i);
  assert.equal(runs, 2, 'no step ran for a refused or misconfigured tick');
});
