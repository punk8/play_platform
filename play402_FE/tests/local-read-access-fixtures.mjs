import { viewHarness, testCode } from './local-view-fixtures.mjs';
import { PersistentLocalReadService, readAccessCookieName } from '../src/server/local-read-adapter/service.ts';
import { decodeAccessState, encodeAccessState } from '../src/server/local-read-adapter/state.ts';

export const accessLimits = { maxSessions: 8, maxViews: 8, maxPages: 20, maxSnapshotBytes: 60000, maxStateBytes: 500000 };

// This serial test double is not a durability or database acceptance result.
export class TestAccessStore {
  rows = new Map();
  tail = Promise.resolve();
  failBefore = false;
  failAfter = false;
  transact(binding, work) {
    const pending = this.tail.then(() => {
      if (this.failBefore) throw Error('test-private-storage-failure');
      const saved = this.rows.get(binding.key);
      if (saved && saved.digest !== binding.digest) throw Error('test-configuration-mismatch');
      const state = decodeAccessState(saved?.state ?? null, binding);
      const result = work(state);
      if (result?.then) throw Error('test-async-work-refused');
      const encoded = encodeAccessState(state, binding);
      if (saved || state.grants.length) this.rows.set(binding.key, { digest: binding.digest, state: JSON.parse(encoded) });
      if (this.failAfter) throw Error('test-unknown-write');
      return result;
    });
    this.tail = pending.catch(() => {});
    return pending;
  }
}

export async function accessHarness(options = {}) {
  const h = await viewHarness(true, options.accounts ?? ['alice', 'bob']);
  const store = options.store ?? new TestAccessStore();
  const settings = { realmId: 'access-test', limits: { ...accessLimits, ...options.limits } };
  const metadata = { ...h.metadata, pageSize: 1 };
  const make = (reader = h.reader, patch = {}) => new PersistentLocalReadService(store, reader, metadata, testCode, { ...settings, ...patch });
  const service = make();
  const login = async (target = service, cookie) => {
    const result = await target.handle(h.body('connect', { accessCode: testCode }), cookie);
    if (result.status !== 200) throw Error('Test authorization failed.');
    return readAccessCookieName + '=' + result.cookie;
  };
  const shutdown = () => { service.close(); h.service.close(); };
  return { ...h, store, settings, metadata, service, make, login, shutdown };
}

export function paused() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
