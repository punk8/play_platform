import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalReadService, sessionCookieName } from '../src/server/local-view/service.ts';
import { buildLocalLeaderboard } from '../src/adapters/mock/local-leaderboard.ts';
import { boardHarness } from './local-leaderboard-fixtures.mjs';
import { testCode, viewHarness } from './local-view-fixtures.mjs';

test('authorized board reveals only aggregate rows for the fixed scenario, not other account records', async () => {
  const h = boardHarness(), metadata = { ...h.binding, accounts: [h.ledger.read().balances[0].account], pageSize: 2 };
  const service = new LocalReadService({ leaderboard: async () => buildLocalLeaderboard(h.store, h.scope) }, metadata, testCode);
  try {
    const request = { op: 'leaderboard', requestId: 'board', accountId: 'alice' };
    assert.equal((await service.handle(request)).status, 401);
    const connected = await service.handle({ op: 'connect', requestId: 'connect', accessCode: testCode });
    const cookie = sessionCookieName + '=' + connected.cookie, before = h.store.checkpoints(h.scope);
    const result = await service.handle(request, cookie); assert.equal(result.status, 200);
    assert.deepEqual(result.body.data.items.map(x => x.accountId), ['alice', 'bob', 'carol']);
    assert.deepEqual(result.body.data.items.map(x => Object.keys(x).sort()), Array(3).fill(['accountId', 'rank', 'ticketCount']));
    assert.equal((await service.handle({ ...request, accountId: 'bob' }, cookie)).status, 403);
    assert.equal((await service.handle({ op: 'transaction', requestId: 'tx', accountId: 'bob', transactionId: h.ledger.read().transactions[0].ref.id }, cookie)).status, 403);
    for (const extra of [{ scope: { ...h.scope, scenarioId: 'other' } }, { roundId: 'other' }, { includeZero: true }, { sync: true }, { cursor: 'other' }]) assert.equal((await service.handle({ ...request, ...extra }, cookie)).status, 400);
    assert.deepEqual(h.store.checkpoints(h.scope), before);
  } finally { service.close(); }
});
test('an absent projection returns not-ready without initializing or synchronizing it', async () => {
  const h = await viewHarness(), reader = { ...h.reader, leaderboard: async () => buildLocalLeaderboard({ load: key => key.namespace === 'participation-read-model' ? null : h.store.load(key) }, h.scope) };
  const service = new LocalReadService(reader, h.metadata, testCode);
  try { const cookie = await h.login(service); const r = await service.handle(h.body('leaderboard', { accountId: 'alice' }), cookie); assert.equal(r.status, 409); assert.equal(r.body.error.code, 'NOT_READY'); }
  finally { service.close(); h.service.close(); }
});
test('a board read finishing after disconnect cannot disclose its previously authorized results', async () => {
  const h = await viewHarness(); let release;
  const service = new LocalReadService({ ...h.reader, leaderboard: () => new Promise(resolve => { release = resolve; }) }, h.metadata, testCode);
  try { const cookie = await h.login(service), pending = service.handle(h.body('leaderboard', { accountId: 'alice' }), cookie);
    await service.handle(h.body('disconnect'), cookie); assert.equal(typeof release, 'function'); release(buildLocalLeaderboard(h.store, h.scope));
    const result = await pending; assert.equal(result.status, 401); assert.equal('data' in result.body, false);
  } finally { service.close(); h.service.close(); }
});
test('board storage errors remain safe query errors without exposing source details', async () => {
  const h = await viewHarness(), service = new LocalReadService({ ...h.reader, leaderboard: async () => { throw Error('private database failure'); } }, h.metadata, testCode);
  try { const r = await service.handle(h.body('leaderboard', { accountId: 'alice' }), await h.login(service)); assert.equal(r.status, 503); assert.equal(r.body.error.code, 'QUERY_FAILED'); assert.equal(JSON.stringify(r).includes('private'), false); }
  finally { service.close(); h.service.close(); }
});
