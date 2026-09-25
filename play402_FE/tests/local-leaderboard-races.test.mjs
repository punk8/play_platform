import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalViewController } from '../src/adapters/client/local-view-controller.ts';
import { LocalReadService, sessionCookieName } from '../src/server/local-view/service.ts';
import { viewHarness, testCode } from './local-view-fixtures.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function replyAs(kind, body, result) {
  if (kind === 'transport-error') throw Error('private response detail');
  if (kind === 'malformed') return { schemaVersion: 1, requestId: 'unrelated', ok: true, data: null };
  if (kind === 'success') return result;
  return { schemaVersion: 1, requestId: body.requestId, ok: false, error: { code: kind } };
}
async function setup(t, populate = true) {
  const h = await viewHarness(populate);
  let cookie, intercept;
  const calls = [], releases = [];
  const base = async body => {
    const response = await h.service.handle(body, cookie);
    if (response.cookie !== undefined) cookie = sessionCookieName + '=' + response.cookie;
    return response.body;
  };
  const controller = new LocalViewController(async body => {
    calls.push(body.op);
    return intercept ? intercept(body, base) : base(body);
  });
  t.after(() => {
    releases.forEach(release => release.resolve());
    intercept = undefined;
    controller.stop();
    h.service.close();
  });
  controller.start(); await flush(); await controller.connect(testCode); await flush();
  assert.equal(controller.snapshot().leaderboard.phase, 'ready');
  const before = h.ledger.read();
  return {
    ...h, controller, calls,
    intercept: fn => { intercept = fn; },
    holdBoard(kind = 'success') {
      const entered = deferred(), release = deferred();
      let held = false;
      releases.push(release);
      intercept = async (body, next) => {
        const result = await next(body);
        if (body.op === 'leaderboard' && !held) {
          held = true; entered.resolve(); await release.promise;
          return replyAs(kind, body, result);
        }
        return result;
      };
      return { entered, release };
    },
    unchanged() {
      assert.deepEqual(h.ledger.read(), before);
      assert.ok(calls.every(op => ['session', 'connect', 'disconnect', 'release', 'round', 'entries', 'leaderboard'].includes(op)));
    },
  };
}

for (const oldReply of ['AUTH_REQUIRED', 'malformed', 'transport-error']) {
  test(`new board refresh ignores older ${oldReply} for the same account`, { timeout: 5000 }, async t => {
    const h = await setup(t), delay = h.holdBoard(oldReply);
    const pending = h.controller.readLeaderboard(); await delay.entered.promise;
    await h.controller.readLeaderboard();
    const current = h.controller.snapshot();
    assert.equal(current.status, 'connected');
    assert.equal(current.leaderboard.phase, 'ready');
    delay.release.resolve(); await pending;
    assert.equal(h.controller.snapshot(), current);
    h.unchanged();
  });
}

for (const latestReply of ['QUERY_FAILED', 'malformed']) {
  test(`older board success cannot replace a newer ${latestReply}`, { timeout: 5000 }, async t => {
    const h = await setup(t), delay = h.holdBoard();
    const pending = h.controller.readLeaderboard(); await delay.entered.promise;
    h.intercept(async (body, base) => replyAs(latestReply, body, await base(body)));
    await h.controller.readLeaderboard();
    const current = h.controller.snapshot();
    assert.equal(current.status, 'connected');
    assert.equal(current.leaderboard.phase, 'error');
    assert.equal(current.leaderboard.value, null);
    delay.release.resolve(); await pending;
    assert.equal(h.controller.snapshot(), current);
    h.unchanged();
  });
}

for (const lifecycle of ['disconnect', 'reconnect', 'restart']) {
  for (const oldReply of ['success', 'AUTH_REQUIRED']) {
    test(`board ${oldReply} from before ${lifecycle} cannot restore or clear session data`, { timeout: 5000 }, async t => {
      const h = await setup(t), delay = h.holdBoard(oldReply);
      const pending = h.controller.readLeaderboard(); await delay.entered.promise;
      if (lifecycle === 'restart') {
        h.controller.stop(); h.controller.start();
        assert.equal(h.controller.snapshot().leaderboard.value, null);
      } else {
        await h.controller.disconnect();
        assert.equal(h.controller.snapshot().leaderboard.value, null);
        if (lifecycle === 'reconnect') await h.controller.connect(testCode);
      }
      await flush();
      const current = h.controller.snapshot();
      assert.equal(current.status, lifecycle === 'disconnect' ? 'disconnected' : 'connected');
      assert.equal(current.leaderboard.phase, lifecycle === 'disconnect' ? 'idle' : 'ready');
      delay.release.resolve(); await pending;
      assert.equal(h.controller.snapshot(), current);
      h.unchanged();
    });
  }
}

test('stopped board controller ignores a late transport failure without notifying observers', { timeout: 5000 }, async t => {
  const h = await setup(t), delay = h.holdBoard('transport-error');
  let notifications = 0;
  const unsubscribe = h.controller.subscribe(() => { notifications++; });
  t.after(unsubscribe);
  const pending = h.controller.readLeaderboard(); await delay.entered.promise;
  h.controller.stop();
  const current = h.controller.snapshot(), count = notifications;
  delay.release.resolve(); await pending;
  assert.equal(h.controller.snapshot(), current);
  assert.equal(notifications, count);
  h.unchanged();
});

for (const resource of ['round', 'entries']) {
  test(`authorization loss from ${resource} invalidates an in-flight board`, { timeout: 5000 }, async t => {
    const h = await setup(t), delay = h.holdBoard();
    const pending = h.controller.readLeaderboard(); await delay.entered.promise;
    h.intercept(async (body, base) => body.op === resource
      ? replyAs('AUTH_REQUIRED', body) : base(body));
    if (resource === 'round') await h.controller.readRound();
    else await h.controller.readEntries();
    const current = h.controller.snapshot();
    assert.equal(current.status, 'disconnected');
    for (const key of ['round', 'entries', 'transaction', 'leaderboard']) assert.equal(current[key].value, null);
    delay.release.resolve(); await pending;
    assert.equal(h.controller.snapshot(), current);
    h.unchanged();
  });
}

test('not-ready is not an empty board, and recovery requires a manual read', { timeout: 5000 }, async t => {
  const h = await setup(t, false);
  assert.deepEqual(h.controller.snapshot().leaderboard.value.items, []);
  h.intercept(async (body, base) => body.op === 'leaderboard' ? replyAs('NOT_READY', body) : base(body));
  await h.controller.readLeaderboard();
  assert.equal(h.controller.snapshot().leaderboard.phase, 'error');
  assert.equal(h.controller.snapshot().leaderboard.value, null);
  assert.match(h.controller.snapshot().leaderboard.message, /Data is not synced/);
  h.intercept(undefined);
  const count = h.calls.length;
  await flush(); await flush();
  assert.equal(h.calls.length, count);
  assert.equal(h.controller.snapshot().leaderboard.phase, 'error');
  await h.controller.readLeaderboard();
  assert.equal(h.controller.snapshot().leaderboard.phase, 'ready');
  assert.deepEqual(h.controller.snapshot().leaderboard.value.items, []);
  h.unchanged();
});

for (const revocation of ['rotate', 'close']) {
  test(`server withholds pending board after session ${revocation}`, { timeout: 5000 }, async () => {
    const h = await viewHarness(), entered = deferred(), release = deferred(), before = h.ledger.read();
    const service = new LocalReadService({ ...h.reader, leaderboard: async (...args) => {
      const result = await h.reader.leaderboard(...args);
      entered.resolve(); await release.promise; return result;
    } }, h.metadata, testCode);
    try {
      const cookie = await h.login(service), request = h.body('leaderboard', { accountId: 'alice' });
      const pending = service.handle(request, cookie); await entered.promise;
      let replacementCookie;
      if (revocation === 'close') service.close();
      else {
        const replacement = await service.handle(h.body('connect', { accessCode: testCode }), cookie);
        assert.equal(replacement.status, 200);
        replacementCookie = sessionCookieName + '=' + replacement.cookie;
        assert.notEqual(replacementCookie, cookie);
      }
      release.resolve();
      assert.deepEqual(await pending, {
        status: 401,
        body: { schemaVersion: 1, requestId: request.requestId, ok: false, error: { code: 'AUTH_REQUIRED' } },
      });
      assert.equal((await service.handle(h.body('session'), cookie)).status, 401);
      if (replacementCookie) {
        assert.equal((await service.handle(h.body('session'), replacementCookie)).status, 200);
        assert.equal((await service.handle(h.body('leaderboard', { accountId: 'alice' }), replacementCookie)).status, 200);
      }
      assert.deepEqual(h.ledger.read(), before);
    } finally { release.resolve(); service.close(); h.service.close(); }
  });
}
