import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createLocalV8Server } from '../src/server/local-v8/http.ts';
import { LocalPurchaseService } from '../src/server/local-purchase/service.ts';
import { viewHarness, testCode } from './local-view-fixtures.mjs';
import { purchaseCode } from './local-purchase-fixtures.mjs';
import { createLocalReadServer } from '../src/server/local-view/http.ts';
import { createLocalPurchaseServer } from '../src/server/local-purchase/http.ts';

async function setup(t) {
  const h = await viewHarness(), writes = [], previews = [];
  const purchase = new LocalPurchaseService({ inspect: async () => h.ledger.read(), apply: async (_scope, command) => {
    writes.push(command.type); return h.ledger.apply(command);
  } }, h.reader, { capability: 'simulate-purchase', binding: h.metadata }, purchaseCode);
  const server = createLocalV8Server(h.service, purchase, 0, async (req, res) => { previews.push(req.url); res.end('page'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, origin = 'http://127.0.0.1:' + port;
  t.after(async () => { h.service.close(); purchase.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = (path, body, headers = {}, method = body ? 'POST' : 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method,
      headers: { Host: '127.0.0.1:' + port, Origin: origin, 'Content-Type': 'application/json',
        ...(path === '/local-buy/api' ? { 'X-Local-Purchase': '1' } : { 'X-Local-View': '1' }), ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text,
        data: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const call = (path, op, extra = {}, cookie) => request(path, { op, requestId: randomUUID(), ...extra }, cookie ? { Cookie: cookie } : {});
  const login = async (path, accessCode) => {
    const result = await call(path, 'connect', { accessCode }); assert.equal(result.status, 200);
    return result.headers['set-cookie'][0].split(';')[0];
  };
  return { ...h, purchase, writes, previews, request, call, login };
}
const readApi = '/local-sim/api', buyApi = '/local-buy/api';

test('V8 routes are opt-in: original standalone listeners retain their route boundaries', async t => {
  const h = await setup(t); let forwarded = 0;
  for (const [factory, service, otherPage] of [[createLocalReadServer, h.service, '/local-buy'], [createLocalPurchaseServer, h.purchase, '/local-sim']]) {
    const server = factory(service, 0, async (_req, res) => { forwarded++; res.end('page'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    try {
      for (const path of ['/local-v8', '/playpot/hero-drum-refined.png', otherPage]) assert.equal((await fetch(origin + path)).status, 404);
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
  assert.equal(forwarded, 0); assert.deepEqual(h.writes, []);
});

test('V8 listener serves only approved pages and artwork, with preview security headers', async t => {
  const h = await setup(t), before = h.ledger.read();
  for (const path of ['/local-v8', '/local-sim', '/local-buy', '/playpot/hero-drum-refined.png', '/playpot/brand-icon.png']) {
    const r = await h.request(path); assert.equal(r.status, 200, path);
    assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['x-frame-options'], 'DENY');
  }
  for (const path of ['/', '/play', '/api/spins', '/api/lucky-draw', '/paywall', '/lucky-draw', '/local-v8/api', '/local-v8/extra', '/local-buy/extra', '/_next/image', '/playpot/reference.png']) {
    assert.equal((await h.request(path)).status, 404, path);
  }
  assert.equal(h.previews.length, 5); assert.deepEqual(h.writes, []); assert.deepEqual(h.ledger.read(), before);
});
test('read and purchase codes, cookies and grants cannot authorize the other capability', async t => {
  const h = await setup(t), before = h.ledger.read();
  assert.equal((await h.call(readApi, 'connect', { accessCode: purchaseCode })).status, 401);
  assert.equal((await h.call(buyApi, 'connect', { accessCode: testCode })).status, 401);
  const readCookie = await h.login(readApi, testCode), buyCookie = await h.login(buyApi, purchaseCode);
  assert.notEqual(readCookie, buyCookie);
  assert.equal((await h.call(buyApi, 'overview', { accountId: 'alice' }, readCookie)).status, 401);
  assert.equal((await h.call(readApi, 'round', { accountId: 'alice' }, buyCookie)).status, 401);
  const read = await h.call(readApi, 'connect', { accessCode: testCode }, readCookie);
  const buy = await h.call(buyApi, 'connect', { accessCode: purchaseCode }, buyCookie);
  assert.match(read.headers['set-cookie'][0], /Path=\/local-sim; HttpOnly; SameSite=Strict/);
  assert.match(buy.headers['set-cookie'][0], /Path=\/local-buy; HttpOnly; SameSite=Strict/);
  assert.deepEqual(h.writes, []); assert.deepEqual(h.ledger.read(), before);
});
test('V8 query cannot buy; separate confirmed purchase remains behind until explicit synchronization', async t => {
  const h = await setup(t), readCookie = await h.login(readApi, testCode), before = h.ledger.read();
  const draft = { accountId: 'alice', purchaseId: 'web-buy-' + randomUUID(), ticketCount: '2' };
  assert.equal((await h.call(readApi, 'draft', draft, readCookie)).status, 400);
  assert.deepEqual(h.ledger.read(), before);
  const buyCookie = await h.login(buyApi, purchaseCode);
  const staged = await h.call(buyApi, 'draft', draft, buyCookie);
  assert.equal(staged.status, 200);
  const tx = h.ledger.read().transactions.at(-1);
  assert.equal(tx.status, 'awaiting-confirmation');
  assert.equal(h.ledger.read().round.totalTickets, before.round.totalTickets);
  const confirmed = await h.call(buyApi, 'confirm', { accountId: 'alice', transactionId: tx.ref.id, amountAtoms: tx.amountAtoms }, buyCookie);
  assert.equal(confirmed.status, 200);
  const after = h.ledger.read(); assert.equal(after.round.totalTickets, '8');
  const board = await h.call(readApi, 'leaderboard', { accountId: 'alice' }, readCookie);
  assert.equal(board.data.data.round.freshness.state, 'behind'); assert.equal(board.data.data.round.round.totalTickets, '6');
  assert.deepEqual(h.ledger.read(), after);
  h.model.sync();
  const synced = await h.call(readApi, 'leaderboard', { accountId: 'alice' }, readCookie);
  assert.equal(synced.data.data.round.round.totalTickets, '8');
  assert.deepEqual(h.ledger.read(), after);
});
test('disconnecting one capability does not silently revoke or grant the other', async t => {
  const h = await setup(t), readCookie = await h.login(readApi, testCode), buyCookie = await h.login(buyApi, purchaseCode);
  await h.call(readApi, 'disconnect', {}, readCookie);
  assert.equal((await h.call(readApi, 'session', {}, readCookie)).status, 401);
  assert.equal((await h.call(buyApi, 'session', {}, buyCookie)).status, 200);
  const newRead = await h.login(readApi, testCode);
  await h.call(buyApi, 'disconnect', {}, buyCookie);
  assert.equal((await h.call(buyApi, 'session', {}, buyCookie)).status, 401);
  assert.equal((await h.call(readApi, 'session', {}, newRead)).status, 200);
  assert.deepEqual(h.writes, []);
});
test('combined listener retains exact Host, Origin, proxy, marker, path and method guards', async t => {
  const h = await setup(t);
  for (const path of [readApi, buyApi]) {
    for (const headers of [{ Host: 'attacker.example' }, { Origin: 'https://attacker.example' }, { 'X-Forwarded-For': '127.0.0.1' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'X-Local-View': '', 'X-Local-Purchase': '' }]) {
      assert.equal((await h.request(path, { op: 'session', requestId: 'request' }, headers)).status, 403);
    }
  }
  for (const path of ['/local-buy%2fapi', '/_next/static/../../local-buy/api', '//local-v8']) assert.equal((await h.request(path)).status, 403);
  assert.equal((await h.request('/local-v8', { op: 'confirm' })).status, 404);
  assert.deepEqual(h.previews, []); assert.deepEqual(h.writes, []);
});
