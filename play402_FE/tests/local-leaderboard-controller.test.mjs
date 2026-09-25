import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalViewController } from '../src/adapters/client/local-view-controller.ts';
import { viewHarness, testCode } from './local-view-fixtures.mjs';
import { sessionCookieName } from '../src/server/local-view/service.ts';
const flush = () => new Promise(resolve => setImmediate(resolve));
async function setup() {
  const h = await viewHarness(); let cookie, intercept;
  const calls = [], base = async body => { const r = await h.service.handle(body, cookie); if (r.cookie !== undefined) cookie = sessionCookieName + '=' + r.cookie; return r.body; };
  const controller = new LocalViewController(async body => { calls.push(body.op); return intercept ? intercept(body, base) : base(body); });
  controller.start(); await flush(); await controller.connect(testCode); await flush();
  return { ...h, controller, calls, intercept: fn => { intercept = fn; }, close: () => { controller.stop(); h.service.close(); } };
}
test('connection and explicit refresh read a validated board without auto-sync or purchase', async () => {
  const h = await setup(); try {
    assert.equal(h.controller.snapshot().leaderboard.phase, 'ready');
    assert.deepEqual(h.controller.snapshot().leaderboard.value.items.map(x => x.rank), [1, 1]);
    h.buy('later', '1', 'bob'); const before = h.ledger.read();
    await h.controller.readLeaderboard(); assert.equal(h.controller.snapshot().leaderboard.value.round.freshness.state, 'behind');
    const count = h.calls.length; await flush(); await flush(); assert.equal(h.calls.length, count);
    assert.ok(!h.calls.some(x => ['sync', 'buy', 'execute'].includes(x))); assert.deepEqual(h.ledger.read(), before);
  } finally { h.close(); }
});
test('a newer board refresh wins over a late result for the same account', async () => {
  const h = await setup(); let release, held = false;
  try {
    h.intercept(async (body, base) => { const result = await base(body); if (body.op === 'leaderboard' && !held) { held = true; await new Promise(resolve => { release = resolve; }); } return result; });
    const old = h.controller.readLeaderboard(); await flush(); h.buy('more', '1', 'bob'); h.model.sync();
    await h.controller.readLeaderboard(); const current = h.controller.snapshot(); release(); await old;
    assert.equal(h.controller.snapshot(), current); assert.equal(current.leaderboard.value.items[0].accountId, 'bob');
  } finally { release?.(); h.close(); }
});
for (const stale of ['success', 'auth-error', 'malformed']) test(`switching accounts clears the board and ignores late ${stale}`, async () => {
  const h = await setup(); let release;
  try {
    h.intercept(async (body, base) => { const result = await base(body); if (body.op === 'leaderboard' && body.accountId === 'alice') {
      await new Promise(resolve => { release = resolve; });
      if (stale === 'auth-error') return { schemaVersion: 1, requestId: body.requestId, ok: false, error: { code: 'AUTH_REQUIRED' } };
      if (stale === 'malformed') return { requestId: 'wrong' };
    } return result; });
    const old = h.controller.readLeaderboard(); await flush(); h.controller.selectAccount('bob');
    assert.equal(h.controller.snapshot().leaderboard.value, null); await flush(); const current = h.controller.snapshot();
    release(); await old; assert.equal(h.controller.snapshot(), current); assert.equal(current.accountId, 'bob'); assert.equal(current.status, 'connected');
  } finally { release?.(); h.close(); }
});
test('malformed board fails closed, current authorization loss clears all data, disconnected reads are inert', async () => {
  const h = await setup(); try {
    h.intercept(async (body, base) => { const result = await base(body); if (body.op === 'leaderboard') result.data.items[0].rank = 9; return result; });
    await h.controller.readLeaderboard(); assert.equal(h.controller.snapshot().leaderboard.phase, 'error'); assert.equal(h.controller.snapshot().leaderboard.value, null);
    h.intercept(undefined); h.service.close(); await h.controller.readLeaderboard(); assert.equal(h.controller.snapshot().status, 'disconnected');
    assert.equal(h.controller.snapshot().leaderboard.value, null); const before = h.calls.length; await h.controller.readLeaderboard(); assert.equal(h.calls.length, before);
  } finally { h.close(); }
});
