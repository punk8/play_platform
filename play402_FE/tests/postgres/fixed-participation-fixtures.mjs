import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { historyFixture, cloneHistory } from '../index-participation-pages-fixtures.mjs';

export const realmNames = Object.freeze({
  main: 'sa04-pg-views-main-v1',
  capacity: 'sa04-pg-views-capacity-v1',
  unicode: 'sa04-pg-views-unicode-v1',
});

export function fixedPgFixture(kind = 'main') {
  assert.ok(Object.hasOwn(realmNames, kind));
  const input = historyFixture();
  if (kind === 'unicode') {
    input.expected.query.asset.symbol = 'U-\ud800';
    for (const page of input.packet.pages) page.query.asset.symbol = 'U-\ud800';
  }
  return { input, config: cloneHistory({ realmId: realmNames[kind],
    queries: [{ queryId: 'query-one', query: input.expected.query, source: input.expected.source }],
    limits: input.limits, maxEncodedBytes: 131072, maxGrants: kind === 'capacity' ? 1 : 4,
    maxViewsPerGrant: kind === 'capacity' ? 1 : 4, maxStateBytes: 1048576 }) };
}

export function expectStatus(value, status) {
  assert.equal(value.schemaVersion, 1);
  assert.equal(value.executionKind, 'simulated-fixed-participation-view');
  assert.equal(value.status, status);
  return value;
}

export function expectFailure(value, status) {
  expectStatus(value, status);
  assert.match(value.reason, /^[a-z][a-z-]*$/);
  for (const key of ['page', 'pages', 'encoded', 'credential', 'cause', 'stack']) {
    assert.equal(key in value, false);
  }
  return value;
}

/** Pause outside the real database transaction; never hold a source operation inside a transaction. */
export function pauseFixedPort(store, operation) {
  let entered, resume, consumed = false;
  const arrived = new Promise(resolve => { entered = resolve; });
  const released = new Promise(resolve => { resume = resolve; });
  return { arrived, release: resume, port: {
    async transact(binding, current, work) {
      if (!consumed && current === operation) {
        consumed = true; entered(); await released;
      }
      return store.transact(binding, current, work);
    },
  } };
}

/** Only simulated credentials travel over stdin; child output contains a safe service reply, not secrets. */
export function fixedPageInChild(input) {
  let serialized;
  try {
    serialized = JSON.stringify(input);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 131072) throw Error();
  } catch { return Promise.reject(Error('Fixed view child input is invalid.')); }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx',
      fileURLToPath(new URL('./fixed-participation-process.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', invalid = false, settled = false;
    const timer = setTimeout(() => { invalid = true; child.kill(); }, 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (Buffer.byteLength(output, 'utf8') > 131072) { invalid = true; child.kill(); }
    });
    child.stderr.resume();
    child.on('error', () => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(Error('Fixed view child could not start.'));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (invalid || code !== 0) return reject(Error('Fixed view child failed.'));
      try {
        const value = JSON.parse(output);
        if (value === null || typeof value !== 'object' || 'credential' in value || 'config' in value) throw Error();
        resolve(value);
      } catch { reject(Error('Fixed view child returned an invalid reply.')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(serialized);
  });
}
