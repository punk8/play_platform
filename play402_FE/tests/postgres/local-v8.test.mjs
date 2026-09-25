import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime.ts';
import { LocalReadService } from '../../src/server/local-view/service.ts';
import { LocalPurchaseService } from '../../src/server/local-purchase/service.ts';
import { createLocalV8Server } from '../../src/server/local-v8/http.ts';
import { participationScope } from '../participation-fixtures.mjs';
import { boardInitialization } from '../local-leaderboard-fixtures.mjs';
import { virtualAccount } from '../../src/modules/foundation/references.ts';

const run = randomUUID().slice(0, 8), readCode = 'a'.repeat(64), buyCode = 'b'.repeat(64);
let pool, store, writer, reader;
before(async () => { pool = createLocalPool(await readLocalConfig()); store = new PgScenarioStore(pool); writer = new PersistentParticipationRuntime(store); reader = new PersistentParticipationReadRuntime(store); });
after(async () => { await pool?.end(); });
async function initialize(id) { const scope = participationScope(`b15-${run}-${id}`); await writer.initialize(scope, boardInitialization()); return scope; }
async function open(t, scope) {
  const source = await writer.inspect(scope), common = { scope, round: source.vault.round, asset: source.vault.asset, pageSize: 1 };
  const read = new LocalReadService(reader, { ...common, accounts: ['alice', 'bob'].map(id => virtualAccount(scope, id)) }, readCode);
  const purchase = new LocalPurchaseService(writer, reader, { capability: 'simulate-purchase', binding: { ...common, accounts: [virtualAccount(scope, 'alice')] } }, buyCode);
  const server = createLocalV8Server(read, purchase, 0);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let closed = false;
  const close = async () => { if (closed) return; closed = true; read.close(); purchase.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); };
  t.after(close);
  const post = async (kind, op, fields = {}, cookie) => {
    const res = await fetch(origin + (kind === 'read' ? '/local-sim/api' : '/local-buy/api'), { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', [kind === 'read' ? 'X-Local-View' : 'X-Local-Purchase']: '1', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ op, requestId: randomUUID(), ...fields }) });
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const readLogin = await post('read', 'connect', { accessCode: readCode }), buyLogin = await post('buy', 'connect', { accessCode: buyCode });
  assert.equal(readLogin.status, 200); assert.equal(buyLogin.status, 200);
  const draft = async () => {
    const r = await post('buy', 'draft', { accountId: 'alice', purchaseId: 'web-buy-' + randomUUID(), ticketCount: '2' }, buyLogin.cookie);
    assert.equal(r.status, 200); return r.body.data.transaction;
  };
  return { post, draft, close, readCookie: readLogin.cookie, buyCookie: buyLogin.cookie };
}
test('PG V8: explicit purchase is durable, read totals change only after explicit sync', async t => {
  const scope = await initialize('flow'), h = await open(t, scope);
  assert.equal((await h.post('read', 'leaderboard', { accountId: 'alice' }, h.readCookie)).body.error.code, 'NOT_READY');
  await reader.sync(scope); const tx = await h.draft();
  assert.equal((await writer.inspect(scope)).round.totalTickets, '0');
  const confirmed = await h.post('buy', 'confirm', { accountId: 'alice', transactionId: tx.ref.id, amountAtoms: tx.amountAtoms }, h.buyCookie);
  assert.equal(confirmed.body.data.transaction.status, 'confirmed');
  const before = await store.read(scope), board = await h.post('read', 'leaderboard', { accountId: 'alice' }, h.readCookie);
  assert.equal(board.body.data.round.freshness.state, 'behind'); assert.deepEqual(board.body.data.items, []);
  assert.deepEqual(await store.read(scope), before);
  await reader.sync(scope);
  const synced = await store.read(scope), result = await h.post('read', 'leaderboard', { accountId: 'alice' }, h.readCookie);
  assert.deepEqual(result.body.data.items.map(row => [row.accountId, row.ticketCount, row.rank]), [['alice', '2', 1]]);
  assert.deepEqual(await store.read(scope), synced);
});
test('PG V8: fresh services reject old grants and recover pending records without executing', async t => {
  const scope = await initialize('restore'), first = await open(t, scope), tx = await first.draft(), before = await store.read(scope);
  await first.close(); const second = await open(t, scope);
  assert.equal((await second.post('read', 'session', {}, first.readCookie)).status, 401);
  assert.equal((await second.post('buy', 'session', {}, first.buyCookie)).status, 401);
  const record = await second.post('buy', 'transaction', { accountId: 'alice', transactionId: tx.ref.id }, second.buyCookie);
  assert.equal(record.body.data.transaction.status, 'awaiting-confirmation');
  assert.deepEqual(await store.read(scope), before);
});
test('PG V8: wider read access never widens the explicit purchase account list', async t => {
  const scope = await initialize('access'), h = await open(t, scope); await reader.sync(scope);
  const before = await store.read(scope);
  assert.equal((await h.post('read', 'round', { accountId: 'bob' }, h.readCookie)).status, 200);
  assert.equal((await h.post('buy', 'overview', { accountId: 'bob' }, h.buyCookie)).status, 403);
  assert.equal((await h.post('buy', 'draft', { accountId: 'bob', purchaseId: 'web-buy-' + randomUUID(), ticketCount: '1' }, h.buyCookie)).status, 403);
  assert.equal((await h.post('buy', 'overview', { accountId: 'alice' }, h.readCookie)).status, 401);
  assert.equal((await h.post('read', 'round', { accountId: 'alice' }, h.buyCookie)).status, 401);
  assert.deepEqual(await store.read(scope), before);
});
