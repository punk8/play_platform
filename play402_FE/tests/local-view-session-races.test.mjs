import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalReadService, sessionCookieName } from '../src/server/local-view/service.ts';
import { LocalViewController } from '../src/adapters/client/local-view-controller.ts';
import { viewHarness, testCode } from './local-view-fixtures.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

// Delay an already computed result, without introducing timers or changing the ledger.
function delayedReader(h, resource) {
  const entered = deferred(), release = deferred();
  let held = false;
  const hold = async result => {
    if (!held) { held = true; entered.resolve(); await release.promise; }
    return result;
  };
  const reader = { ...h.reader };
  if (resource === 'entries') {
    reader.entries = (...args) => {
      const query = h.reader.entries(...args);
      return { read: async (...input) => hold(await query.read(...input)) };
    };
  } else reader[resource] = async (...args) => hold(await h.reader[resource](...args));
  return { reader, entered, release };
}

function readRequest(h, resource) {
  if (resource === 'entries') return h.entries();
  return h.body(resource, {
    accountId: 'alice',
    ...(resource === 'transaction' ? { transactionId: h.ledger.read().transactions[0].ref.id } : {}),
  });
}

for (const resource of ['round', 'entries', 'transaction']) {
  for (const revocation of ['disconnect', 'rotate', 'close']) {
    test(`pending ${resource} cannot reveal its result after session ${revocation}`, { timeout: 5000 }, async () => {
      const h = await viewHarness(), before = h.ledger.read();
      const delay = delayedReader(h, resource);
      const service = new LocalReadService(delay.reader, h.metadata, testCode);
      try {
        const cookie = await h.login(service), request = readRequest(h, resource);
        const pending = service.handle(request, cookie);
        await delay.entered.promise;
        if (revocation === 'close') service.close();
        else if (revocation === 'disconnect') await service.handle(h.body('disconnect'), cookie);
        else {
          const replacement = await service.handle(h.body('connect', { accessCode: testCode }), cookie);
          assert.equal(replacement.status, 200);
          assert.notEqual(sessionCookieName + '=' + replacement.cookie, cookie);
          assert.equal((await service.handle(h.body('session'), sessionCookieName + '=' + replacement.cookie)).status, 200);
        }
        delay.release.resolve();
        assert.deepEqual(await pending, {
          status: 401,
          body: { schemaVersion: 1, requestId: request.requestId, ok: false, error: { code: 'AUTH_REQUIRED' } },
        });
        assert.equal((await service.handle(h.body('session'), cookie)).status, 401);
        assert.deepEqual(h.ledger.read(), before);
      } finally { delay.release.resolve(); service.close(); h.service.close(); }
    });
  }
}

for (const replacement of ['release', 'same-query', 'other-account', 'other-tab']) {
  test(`pending ticket page respects ${replacement} query-slot identity`, { timeout: 5000 }, async () => {
    const h = await viewHarness(), before = h.ledger.read();
    const delay = delayedReader(h, 'entries');
    const service = new LocalReadService(delay.reader, h.metadata, testCode);
    try {
      const cookie = await h.login(service), request = h.entries();
      const pending = service.handle(request, cookie);
      await delay.entered.promise;
      let next;
      if (replacement === 'release') {
        next = await service.handle(h.body('release', { accountId: 'alice', viewId: 'tab-one', queryId: 'query-one' }), cookie);
      } else {
        const patch = replacement === 'other-account' ? { accountId: 'bob' }
          : replacement === 'other-tab' ? { viewId: 'tab-two' } : {};
        next = await service.handle(h.entries(patch), cookie);
      }
      assert.equal(next.status, 200);
      delay.release.resolve();
      const old = await pending;
      if (replacement === 'other-tab') {
        assert.equal(old.status, 200);
        assert.equal(old.body.data.query.viewer.accountId, 'alice');
      } else {
        assert.deepEqual(old, {
          status: 409,
          body: { schemaVersion: 1, requestId: request.requestId, ok: false, error: { code: 'CURSOR_UNAVAILABLE' } },
        });
      }
      assert.deepEqual(h.ledger.read(), before);
    } finally { delay.release.resolve(); service.close(); h.service.close(); }
  });
}

for (const resource of ['round', 'entries', 'transaction']) {
  for (const staleReply of ['auth-required', 'malformed']) {
    test(`late ${resource} ${staleReply} cannot disconnect or overwrite a newer account`, { timeout: 5000 }, async () => {
      const h = await viewHarness(), entered = deferred(), release = deferred();
      let cookie, intercept = false;
      const controller = new LocalViewController(async body => {
        const response = await h.service.handle(body, cookie);
        if (response.cookie !== undefined) cookie = sessionCookieName + '=' + response.cookie;
        if (intercept && body.op === resource && body.accountId === 'alice') {
          entered.resolve(); await release.promise;
          return staleReply === 'auth-required'
            ? { schemaVersion: 1, requestId: body.requestId, ok: false, error: { code: 'AUTH_REQUIRED' } }
            : { schemaVersion: 1, requestId: 'wrong-request', ok: true, data: null };
        }
        return response.body;
      });
      try {
        controller.start(); await flush(); await controller.connect(testCode); await flush();
        const before = h.ledger.read();
        intercept = true;
        const pending = resource === 'round' ? controller.readRound()
          : resource === 'entries' ? controller.readEntries()
            : controller.readTransaction(before.transactions[0].ref.id);
        await entered.promise;
        controller.selectAccount('bob'); await flush();
        const current = controller.snapshot();
        assert.equal(current.status, 'connected');
        assert.equal(current.accountId, 'bob');
        assert.equal(current.entries.value.query.viewer.accountId, 'bob');
        assert.equal(current.transaction.value, null);
        release.resolve(); await pending; await flush();
        assert.equal(controller.snapshot(), current);
        assert.deepEqual(h.ledger.read(), before);
      } finally { release.resolve(); controller.stop(); h.service.close(); }
    });
  }
}
