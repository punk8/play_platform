import assert from 'node:assert/strict';
import test from 'node:test';
import { createRelayTransport, DrandRelayTransportError, KNOWN_RELAY_HOSTS } from '../src/adapters/drand-relay-transport/index.ts';

const RELAY_1 = 'https://api.drand.sh';
const RELAY_2 = 'https://api2.drand.sh';
const RELAY_3 = 'https://api3.drand.sh';
const BEACON_1000 = { round: 1000, signature: '06fd5996329504d3a56b482d9222bf7205857d0a9559ddd216ca31a286f6a8cc0a120f021aac2f13553fb164f62bc3a5ca32c76dea88a777b39bcf3cac5fdbd6' };

/** Any read of the thrown value throws, so a transport that inspects or echoes it fails loudly. */
const poison = new Proxy({}, {
  get() { throw new Error('the transport inspected a fetch error'); },
  has() { throw new Error('the transport inspected a fetch error'); },
  ownKeys() { throw new Error('the transport inspected a fetch error'); },
  getOwnPropertyDescriptor() { throw new Error('the transport inspected a fetch error'); },
});

/** A fake fetch answering each call from a queue of behaviours; records every call. */
function fakeFetch(behaviours) {
  const calls = [];
  const queue = [...behaviours];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const behaviour = queue.shift();
    if (behaviour === undefined) throw new Error('unexpected extra request');
    if (behaviour === 'throw') throw poison;
    if (behaviour === 'hang') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    return behaviour();
  };
  return { calls, fetchImpl };
}
const json = (body, status = 200) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function config(overrides = {}) {
  return { relays: [RELAY_1, RELAY_2], timeoutMs: 5000, fetchImpl: async () => json(BEACON_1000)(), ...overrides };
}

function expectConfigError(overrides, code = 'INVALID_CONFIG') {
  assert.throws(() => createRelayTransport(typeof overrides === 'function' ? overrides() : config(overrides)), error => {
    assert.ok(error instanceof DrandRelayTransportError, `expected DrandRelayTransportError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return true;
  });
}

async function expectRejection(promise, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof DrandRelayTransportError, `expected DrandRelayTransportError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.name, 'DrandRelayTransportError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    assert.deepEqual(Reflect.ownKeys(error).filter(key => !['stack', 'name', 'message', 'code'].includes(key)), [], 'no details are attached');
    return true;
  });
}

test('RT01 the configuration is exact: known https hosts only, a bounded timeout, an injected fetch', () => {
  assert.deepEqual([...KNOWN_RELAY_HOSTS], ['api.drand.sh', 'api2.drand.sh', 'api3.drand.sh', 'drand.cloudflare.com']);
  assert.ok(Object.isFrozen(KNOWN_RELAY_HOSTS));
  for (const relays of [
    [], [RELAY_1, RELAY_2, RELAY_3, 'https://drand.cloudflare.com', RELAY_1],
    ['http://api.drand.sh'], ['https://evil.example'], ['https://api.drand.sh/v2'], ['https://api.drand.sh/'],
    ['https://api.drand.sh:8443'], ['https://user@api.drand.sh'], ['https://api.drand.sh?x=1'], ['https://API.drand.sh'],
    [RELAY_1, RELAY_1], 'https://api.drand.sh', [RELAY_1, 7], null,
  ]) expectConfigError({ relays });
  for (const timeoutMs of [999, 30001, 1.5, '5000', -1, null, Number.NaN]) expectConfigError({ timeoutMs });
  for (const fetchImpl of [undefined, null, 'fetch', { fetch() {} }]) expectConfigError({ fetchImpl });
  expectConfigError({ extra: 1 });
  expectConfigError(() => ({ relays: [RELAY_1], timeoutMs: 5000 }));
  expectConfigError(() => null);
  expectConfigError(() => Object.create({ relays: [RELAY_1], timeoutMs: 5000, fetchImpl() {} }));
  assert.equal(typeof createRelayTransport(config()), 'function');
  for (const host of KNOWN_RELAY_HOSTS) assert.equal(typeof createRelayTransport(config({ relays: [`https://${host}`] })), 'function');
});

test('RT02 the request is a plain GET for the v2 beacon of the exact round, with a timeout signal and no redirects', async () => {
  const { calls, fetchImpl } = fakeFetch([json(BEACON_1000)]);
  const transport = createRelayTransport(config({ fetchImpl, timeoutMs: 1000 }));
  await transport('1000');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.drand.sh/v2/beacons/evmnet/rounds/1000');
  const init = calls[0].init;
  assert.deepEqual(Object.keys(init).sort(), ['headers', 'method', 'redirect', 'signal']);
  assert.equal(init.method, 'GET');
  assert.deepEqual(init.headers, { accept: 'application/json' });
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.signal.aborted, false);
});

test('RT03 the first relay that answers is the only one asked, and its body is returned as parsed, untouched', async () => {
  const body = { ...BEACON_1000, extra: { nested: [1, 2, 3] } };
  const { calls, fetchImpl } = fakeFetch([json(body)]);
  const transport = createRelayTransport(config({ fetchImpl }));
  const result = await transport('1000');
  assert.deepEqual(result, body);
  assert.equal(calls.length, 1);
  assert.ok(!Object.isFrozen(result), 'returned as parsed; the scene copies and validates it');
});

test('RT04 a failing relay is skipped without being inspected: throw, non-2xx, oversized body, invalid JSON', async () => {
  const oversized = { ...BEACON_1000, padding: 'x'.repeat(4097) };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > 4096);
  const failures = ['throw', json({ error: 'not found' }, 404), json({ error: 'boom' }, 500), json(oversized), json('{not json'), json({ ok: true }, 301)];
  for (const failure of failures) {
    const { calls, fetchImpl } = fakeFetch([failure, json(BEACON_1000)]);
    const transport = createRelayTransport(config({ fetchImpl }));
    assert.deepEqual(await transport('1000'), BEACON_1000);
    assert.equal(calls.length, 2, `fell through to the second relay after ${typeof failure === 'string' ? failure : 'a bad response'}`);
    assert.equal(calls[1].url, 'https://api2.drand.sh/v2/beacons/evmnet/rounds/1000');
  }
  // A body of exactly the limit is still accepted.
  const exact = JSON.stringify({ round: 1000, signature: 'a'.repeat(4096 - 29) });
  assert.equal(Buffer.byteLength(exact), 4096);
  const { fetchImpl } = fakeFetch([json(exact)]);
  assert.deepEqual(await createRelayTransport(config({ fetchImpl }))('1000'), JSON.parse(exact));
});

test('RT05 when every relay fails the transport fails once, with no details and no further requests', async () => {
  const { calls, fetchImpl } = fakeFetch(['throw', json({}, 503), json('{')]);
  const transport = createRelayTransport(config({ relays: [RELAY_1, RELAY_2, RELAY_3], fetchImpl }));
  await expectRejection(transport('1000'), 'ALL_RELAYS_FAILED');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(c => new URL(c.url).host), ['api.drand.sh', 'api2.drand.sh', 'api3.drand.sh']);
});

test('RT06 the round must be a canonical positive decimal string; nothing is requested otherwise', async () => {
  const { calls, fetchImpl } = fakeFetch([json(BEACON_1000)]);
  const transport = createRelayTransport(config({ fetchImpl }));
  for (const round of ['0', '01', 1000, '', 'latest', '-1', '1.5', null, undefined, '1000 ']) {
    await expectRejection(transport(round), 'INVALID_ROUND');
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await transport('1'), BEACON_1000);
  assert.equal(calls[0].url, 'https://api.drand.sh/v2/beacons/evmnet/rounds/1');
});

test('RT07 the transport keeps its own copy of the configuration', async () => {
  const relays = [RELAY_1];
  const { calls, fetchImpl } = fakeFetch(['throw', json(BEACON_1000)]);
  const cfg = config({ relays, fetchImpl });
  const transport = createRelayTransport(cfg);
  relays.push(RELAY_2);
  cfg.relays = [RELAY_1, RELAY_2, RELAY_3];
  cfg.fetchImpl = async () => { throw new Error('swapped'); };
  await expectRejection(transport('1000'), 'ALL_RELAYS_FAILED');
  assert.equal(calls.length, 1, 'only the relay configured at creation time is used');
});

test('RT08 a relay that never answers is abandoned by the timeout signal and the next relay is asked', async () => {
  const { calls, fetchImpl } = fakeFetch(['hang', json(BEACON_1000)]);
  const transport = createRelayTransport(config({ fetchImpl, timeoutMs: 1000 }));
  // AbortSignal.timeout does not keep the event loop alive by itself; a real socket would. Hold it open here.
  const keepAlive = setTimeout(() => {}, 5000);
  const started = Date.now();
  let result;
  try {
    result = await transport('1000');
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(result, BEACON_1000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 900 && elapsed < 5000, `aborted by the timeout after ${elapsed} ms`);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.signal.aborted, true);
  assert.equal(calls[1].init.signal.aborted, false, 'each attempt has its own signal');
});
