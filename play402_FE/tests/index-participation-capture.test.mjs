import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { encodeParticipationCapture, restoreParticipationCapture } from '../src/adapters/index-participation-capture/index.ts';
import { validateParticipationPages } from '../src/adapters/index-participation-pages/index.ts';
import { parseParticipationPage } from '../src/adapters/client/participation-view-contract.ts';
import { cloneHistory, historyFixture, historyRows } from './index-participation-pages-fixtures.mjs';
import { participationHarness } from './participation-fixtures.mjs';

const encodedCeiling = 131072;
const encode = (input, maxEncodedBytes = encodedCeiling) =>
  encodeParticipationCapture(input.expected, input.packet, input.limits, maxEncodedBytes);
const restore = (input, encoded, maxEncodedBytes = encodedCeiling) =>
  restoreParticipationCapture(input.expected, encoded, input.limits, maxEncodedBytes);

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}

// This fixture serializer is independent of the implementation and only handles known test data.
function fixtureText(expected, packet) {
  return JSON.stringify({ format: 'play402-participation-capture', schemaVersion: 1,
    content: ordered({ expected, packet }) });
}

function deepFrozen(value, frozen = true) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), frozen);
  for (const child of Object.values(value)) deepFrozen(child, frozen);
}

function failure(result, status) {
  assert.ok(['invalid', 'capacity', 'binding-mismatch', 'history-rejected'].includes(result.status), result.status);
  if (status) assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result).sort(), ['executionKind', 'reason', 'schemaVersion', 'status']);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-participation-capture');
  assert.match(result.reason, /^[a-z][a-z-]*$/);
  assert.doesNotMatch(JSON.stringify(result), /source-row-|private|sensitive|provider\.example/);
  deepFrozen(result);
}

function encoded(input, maxEncodedBytes = encodedCeiling) {
  const result = encode(input, maxEncodedBytes);
  assert.equal(result.status, 'encoded');
  assert.deepEqual(Object.keys(result).sort(), ['encoded', 'executionKind', 'schemaVersion', 'status']);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-participation-capture');
  assert.equal(typeof result.encoded, 'string');
  deepFrozen(result);
  return result.encoded;
}

function dimensions(value, depth = 0) {
  let nodes = 1, maxDepth = depth;
  if (value !== null && typeof value === 'object') for (const child of Object.values(value)) {
    const next = dimensions(child, depth + 1);
    nodes += next.nodes;
    maxDepth = Math.max(maxDepth, next.maxDepth);
  }
  return { nodes, maxDepth };
}

for (const [label, options, ids] of [
  ['empty', { rows: [] }, []],
  ['single-page', { pageSize: 2 }, ['source-row-one', 'source-row-two']],
  ['multi-page', {}, ['source-row-one', 'source-row-two']],
]) test(`FC01 ${label} capture round trip preserves independent rows and raw evidence`, () => {
  const input = historyFixture(options), before = cloneHistory(input);
  const text = encoded(input);
  assert.equal(text, fixtureText(before.expected, before.packet));
  const saved = JSON.parse(text);
  assert.deepEqual(saved.content.packet, before.packet);
  assert.deepEqual(saved.content.expected.requests, before.expected.requests);
  assert.deepEqual(saved.content.packet.pages[0].observation, before.packet.pages[0].observation);
  const result = restore(input, text);
  assert.equal(result.status, 'restored');
  assert.deepEqual(Object.keys(result).sort(), ['executionKind', 'result', 'schemaVersion', 'status']);
  assert.deepEqual(result.result, validateParticipationPages(before.expected, before.packet, before.limits));
  assert.deepEqual(result.result.pages.flatMap(page => page.items.map(item => item.sourceRecordId)), ids);
  assert.equal(result.result.rowCount, ids.length);
  assert.equal(result.result.sourceCoverage, 'unverified');
  assert.equal(result.result.completion, 'supplied-chain-checked');
  assert.deepEqual(input, before);
  deepFrozen(input, false);
  deepFrozen(result);
});

test('FC02 property insertion order does not change canonical capture bytes', () => {
  function reverseKeys(value) {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseKeys(value[key])]));
  }
  const first = historyFixture(), reversed = reverseKeys(first);
  const before = JSON.stringify(reversed);
  assert.equal(encoded(first), encoded(reversed));
  assert.equal(encoded(first), encoded(cloneHistory(first)));
  assert.equal(JSON.stringify(reversed), before);
  deepFrozen(reversed, false);
});

test('FC03 a checked summary cannot replace raw observations and the request plan', () => {
  const input = historyFixture();
  const checked = validateParticipationPages(input.expected, input.packet, input.limits);
  assert.equal(checked.status, 'checked');
  failure(encode({ ...input, packet: checked }));
  failure(restore(input, fixtureText(input.expected, checked)));
  failure(restore(input, JSON.stringify({ schemaVersion: 1, status: 'checked', result: checked })));
});

test('FC03 partial errors missing pages and illegal amounts reject the whole capture', () => {
  const mutations = [
    input => { input.packet.pages[1].observation.response.kind = 'partial-error';
      input.packet.pages[1].observation.response.errors = ['query-error']; },
    input => { input.packet.pages.pop(); },
    input => { input.packet.pages[0].items[0].amountAtoms = '2000001'; },
  ];
  for (const mutate of mutations) {
    const input = historyFixture(); mutate(input);
    const before = cloneHistory(input);
    failure(encode(input), 'history-rejected');
    failure(restore(input, fixtureText(input.expected, input.packet)), 'history-rejected');
    assert.deepEqual(input, before);
  }
});

test('FC04 invalid wrapper formats versions missing fields and extra fields are rejected', () => {
  const input = historyFixture();
  const original = JSON.parse(fixtureText(input.expected, input.packet));
  const mutations = [
    value => { value.format = 'other-format'; },
    value => { value.schemaVersion = 2; },
    value => { value.extra = 'sensitive'; },
    value => { value.content.extra = 'sensitive'; },
    value => { delete value.format; },
    value => { delete value.schemaVersion; },
    value => { delete value.content; },
    value => { delete value.content.expected; },
    value => { delete value.content.packet; },
    value => { value.content = null; },
  ];
  for (const mutate of mutations) {
    const value = cloneHistory(original); mutate(value);
    failure(restore(input, JSON.stringify(value)), 'invalid');
  }
  for (const value of [undefined, null, {}, [], 1, true, '', '{', 'null', '[]']) {
    failure(restore(input, value), 'invalid');
  }
});

test('FC04 duplicate keys reordered fields whitespace and alternate escapes are noncanonical', () => {
  const input = historyFixture(), text = encoded(input), value = JSON.parse(text);
  const alternatives = [
    ` ${text}`, `${text}\n`, JSON.stringify(value, null, 2),
    JSON.stringify({ schemaVersion: 1, format: value.format, content: value.content }),
    JSON.stringify({ ...value, content: { packet: value.content.packet, expected: value.content.expected } }),
    text.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    text.replace('"captureId":"history-capture-one"', '"captureId":"wrong","captureId":"history-capture-one"'),
    text.replace('play402-participation-capture', '\\u0070lay402-participation-capture'),
    text.replace('history-capture-one', '\\u0068istory-capture-one'),
  ];
  for (const alternative of alternatives) {
    assert.notEqual(alternative, text);
    failure(restore(input, alternative), 'invalid');
  }
});

test('FC05 recovery compares every trusted binding category rather than only capture or query IDs', () => {
  const mutations = [
    expected => { expected.captureId = 'other-capture'; },
    expected => { expected.query.scope.scenarioId = 'other-scenario'; },
    expected => { expected.query.viewer.accountId = 'bob'; },
    expected => { expected.query.round.roundId = 'round-two'; },
    expected => { expected.query.round.ruleVersion = 'entry-v2'; },
    expected => { expected.query.asset.assetId = 'other-u'; },
    expected => { expected.query.asset.symbol = 'OTHER-U'; },
    expected => { expected.query.asset.decimals = 18; },
    expected => { expected.query.pageSize = 2; },
    expected => { expected.source.sourceId = 'other-source'; },
    expected => { expected.source.deploymentId = 'other-deployment'; },
    expected => { expected.source.modelVersion = 'other-model'; },
    expected => { expected.source.queryKey = 'other-query'; },
    expected => { expected.reference.position = '101'; },
    expected => { expected.reference.observedAtMs = 1001; },
    expected => { expected.reference.branchId = 'branch-two'; },
    expected => { expected.reference.domainId = 'other-domain'; },
    expected => { expected.reference = null; },
    expected => { expected.capabilities.historical = 'unknown'; },
    expected => { expected.capabilities.fixedReference = 'unknown'; },
    expected => { expected.expectedFixedView.position = '91'; },
    expected => { expected.expectedFixedView.referenceId = 'other-fixed-reference'; },
    expected => { expected.expectedFixedView.branchId = null; },
    expected => { expected.expectedFixedView.domainId = 'other-domain'; },
    expected => { expected.requests[1].requestId = 'another-request'; },
    expected => { expected.requests[1].offset = 0; },
    expected => { expected.requests[1].cursor = 'another-cursor'; },
    expected => { expected.requests.reverse(); },
  ];
  const input = historyFixture(), text = encoded(input);
  for (const mutate of mutations) {
    const changed = cloneHistory(input); mutate(changed.expected);
    failure(restore(changed, text), 'binding-mismatch');
  }
});

test('FC05 self-consistent saved account replacement cannot authorize itself', () => {
  const trusted = historyFixture(), forged = historyFixture();
  forged.expected.query.viewer.accountId = 'bob';
  for (const page of forged.packet.pages) {
    page.query.viewer.accountId = 'bob';
    for (const row of page.items) row.accountId = 'bob';
  }
  assert.equal(validateParticipationPages(forged.expected, forged.packet, forged.limits).status, 'checked');
  failure(restore(trusted, fixtureText(forged.expected, forged.packet)), 'binding-mismatch');
});

test('FC06 restored raw evidence is revalidated after canonical tampering', () => {
  for (const mutate of [
    packet => { delete packet.pages[0].observation; },
    packet => { packet.pages[0].observation.response.rows = ['different-row']; },
    packet => { packet.pages[0].observation.binding.modelVersion = 'other-model'; },
    packet => { packet.pages[1].observation.binding.requestId = 'new-request'; },
    packet => { packet.pages[0].observation.fixedView.referenceId = 'other-reference'; },
    packet => { packet.pages[0].observation.verified = true; },
  ]) {
    const input = historyFixture(), packet = cloneHistory(input.packet); mutate(packet);
    failure(restore(input, fixtureText(input.expected, packet)), 'history-rejected');
  }
});

test('FC07 encoded wrapper and core byte budgets are enforced independently at exact boundaries', () => {
  const input = historyFixture();
  const coreBytes = Buffer.byteLength(JSON.stringify({ expected: input.expected, packet: input.packet }));
  const wrapperBytes = Buffer.byteLength(fixtureText(input.expected, input.packet));
  assert.ok(wrapperBytes > coreBytes);
  input.limits.maxBytes = coreBytes;
  const text = encoded(input, wrapperBytes);
  assert.equal(Buffer.byteLength(text), wrapperBytes);
  assert.equal(restore(input, text, wrapperBytes).status, 'restored');
  failure(encode(input, wrapperBytes - 1), 'capacity');
  failure(restore(input, text, wrapperBytes - 1), 'capacity');
  input.limits.maxBytes = coreBytes - 1;
  failure(encode(input, wrapperBytes), 'capacity');
  failure(restore(input, text, wrapperBytes), 'capacity');
});

test('FC07 the wrapper does not consume core node or depth allowances', () => {
  const input = historyFixture();
  const { nodes: maxNodes, maxDepth } = dimensions({ expected: input.expected, packet: input.packet });
  input.limits = { ...input.limits, maxNodes, maxDepth };
  const text = encoded(input);
  assert.equal(restore(input, text).status, 'restored');
  for (const field of ['maxNodes', 'maxDepth']) {
    const changed = cloneHistory(input); changed.limits[field]--;
    failure(encode(changed), 'capacity');
    failure(restore(changed, text), 'capacity');
  }
});

test('FC07 a long trusted progress reference is not charged twice during capture recovery', () => {
  for (const digits of [16000, 34000]) {
    const input = historyFixture();
    input.expected.reference.position = '1'.repeat(digits);
    const core = { expected: input.expected, packet: input.packet };
    const maxBytes = Buffer.byteLength(JSON.stringify(core));
    const { nodes: maxNodes, maxDepth } = dimensions(core);
    input.limits = { ...input.limits, maxBytes, maxNodes, maxDepth };
    const direct = validateParticipationPages(input.expected, input.packet, input.limits);
    assert.equal(direct.status, 'checked');
    assert.equal(direct.pages[1].diagnostic.progress.reference.position, input.expected.reference.position);
    const wrapperBytes = Buffer.byteLength(fixtureText(input.expected, input.packet));
    const text = encoded(input, wrapperBytes);
    const restored = restore(input, text, wrapperBytes);
    assert.equal(restored.status, 'restored');
    assert.deepEqual(restored.result, direct);
    const overCore = { ...input, limits: { ...input.limits, maxBytes: maxBytes - 1 } };
    failure(encode(overCore, wrapperBytes), 'capacity');
    failure(restore(overCore, text, wrapperBytes), 'capacity');
    failure(encode(input, wrapperBytes - 1), 'capacity');
    failure(restore(input, text, wrapperBytes - 1), 'capacity');
  }
});

test('FC07 page and row ceilings remain active during encoding and recovery', () => {
  for (const [options, field] of [[{}, 'maxPages'], [{}, 'maxRows'], [{ pageSize: 2 }, 'maxRowsPerPage']]) {
    const input = historyFixture(options), text = encoded(input);
    input.limits[field] = 1;
    failure(encode(input), 'capacity');
    failure(restore(input, text), 'capacity');
  }
});

test('FC08 encoded capacity has no default and requires a positive safe integer within the ceiling', () => {
  const input = historyFixture(), text = fixtureText(input.expected, input.packet);
  for (const cap of [undefined, null, 0, -1, 0.5, NaN, Infinity, '131072', true, {}, Number.MAX_SAFE_INTEGER + 1]) {
    failure(encodeParticipationCapture(input.expected, input.packet, input.limits, cap), 'invalid');
    failure(restoreParticipationCapture(input.expected, text, input.limits, cap), 'invalid');
  }
  failure(encode(input, encodedCeiling + 1), 'capacity');
  failure(restore(input, text, encodedCeiling + 1), 'capacity');
});

test('FC08 all six core limits are still explicit and independently validated', () => {
  const input = historyFixture(), text = encoded(input);
  for (const field of Object.keys(input.limits)) {
    for (const value of [undefined, 0, -1, 0.5, NaN, Infinity, '1', null, true]) {
      const limits = { ...input.limits, [field]: value };
      if (value === undefined) delete limits[field];
      failure(encode({ ...input, limits }), 'invalid');
      failure(restore({ ...input, limits }, text), 'invalid');
    }
  }
  for (const limits of [undefined, null, {}, [], { ...input.limits, extra: 1 }]) {
    failure(encode({ ...input, limits }), 'invalid');
    failure(restore({ ...input, limits }, text), 'invalid');
  }
});

test('FC08 recovery rejects oversized input before parsing and counts UTF-8 bytes', () => {
  const input = historyFixture();
  failure(restore(input, '{'.repeat(101), 100), 'capacity');
  failure(restore(input, '🧪'.repeat(40), 100), 'capacity');
  for (const symbol of ['U-🧪', 'U-"\\', 'U-\ud800']) {
    const changed = historyFixture();
    changed.expected.query.asset.symbol = symbol;
    for (const page of changed.packet.pages) page.query.asset.symbol = symbol;
    const expectedText = fixtureText(changed.expected, changed.packet);
    const bytes = Buffer.byteLength(expectedText);
    const text = encoded(changed, bytes);
    assert.equal(text, expectedText);
    assert.equal(restore(changed, text, bytes).status, 'restored');
    failure(encode(changed, bytes - 1), 'capacity');
    failure(restore(changed, text, bytes - 1), 'capacity');
  }
});

test('FC09 accessors and toJSON are never called during encoding or trusted recovery input checks', () => {
  let calls = 0;
  for (const side of ['expected', 'packet', 'limits']) {
    const input = historyFixture(), text = fixtureText(input.expected, input.packet);
    Object.defineProperty(input[side], Object.keys(input[side])[0], {
      enumerable: true, get() { calls++; throw Error('private accessor'); },
    });
    failure(encode(input), 'invalid');
    if (side !== 'packet') failure(restore(input, text), 'invalid');
  }
  for (const accessor of [false, true]) {
    const input = historyFixture();
    Object.defineProperty(input.packet, 'toJSON', accessor
      ? { enumerable: true, get() { calls++; throw Error('private serializer'); } }
      : { enumerable: true, value() { calls++; throw Error('private serializer'); } });
    failure(encode(input), 'invalid');
  }
  assert.equal(calls, 0);
});

test('FC09 cycles hidden and symbol properties reject without exposing sensitive inputs', () => {
  for (const mutate of [
    input => { input.packet.cycle = input.packet; },
    input => { Object.defineProperty(input.packet, 'hidden', { value: 'sensitive' }); },
    input => { input.packet[Symbol('private')] = 'sensitive'; },
  ]) {
    const input = historyFixture(); mutate(input);
    failure(encode(input), 'invalid');
  }
});

test('FC09 thrown proxy reflection errors remain safe without claiming proxy isolation', () => {
  const input = historyFixture(); let calls = 0;
  input.packet = new Proxy(input.packet, { ownKeys() { calls++; throw Error('private provider.example'); } });
  failure(encode(input), 'invalid');
  assert.ok(calls > 0);
});

test('FC09 a thrown proxy value is sanitized without inspecting its prototype or message', () => {
  const input = historyFixture(); let inputTraps = 0, thrownValueTraps = 0;
  const thrownValue = new Proxy({}, {
    getPrototypeOf() { thrownValueTraps++; throw Error('private thrown prototype'); },
    get() { thrownValueTraps++; throw Error('private thrown message'); },
  });
  input.packet = new Proxy(input.packet, {
    ownKeys() { inputTraps++; throw thrownValue; },
  });
  failure(encode(input), 'invalid');
  assert.ok(inputTraps > 0);
  assert.equal(thrownValueTraps, 0);
});

test('FC10 returned values are detached deeply frozen and independent of subsequent calls', () => {
  const input = historyFixture(), before = cloneHistory(input);
  const text = encoded(input), first = restore(input, text), firstBefore = cloneHistory(first);
  assert.equal(first.status, 'restored');
  assert.deepEqual(input, before);
  deepFrozen(input, false);
  const rejected = cloneHistory(input); rejected.packet.pages.pop(); failure(encode(rejected));
  const second = restore(cloneHistory(input), text);
  assert.deepEqual(second, first);
  assert.notEqual(second.result, first.result);
  assert.notEqual(second.result.pages, first.result.pages);
  input.packet.pages[0].items[0].amountAtoms = '999';
  input.packet.pages.length = 0;
  input.expected.captureId = 'changed';
  input.limits.maxRows = 1;
  assert.deepEqual(first, firstBefore);
  assert.equal(text, fixtureText(before.expected, before.packet));
  deepFrozen(first);
  assert.throws(() => { first.result.pages[0].items[0].amountAtoms = '1'; }, TypeError);
});

test('FC11 structurally valid row changes do not establish source authenticity', () => {
  const input = historyFixture({ pageSize: 2 }), packet = cloneHistory(input.packet);
  packet.pages[0].items[0].ticketCount = '3';
  packet.pages[0].items[0].amountAtoms = '3000000';
  packet.pages[0].items[0].lastTicket = '3';
  const result = restore(input, fixtureText(input.expected, packet));
  assert.equal(result.status, 'restored');
  assert.equal(result.result.sourceCoverage, 'unverified');
  assert.equal(result.result.completion, 'supplied-chain-checked');
  assert.notDeepEqual(result.result.pages[0].items, historyRows());
  assert.equal(result.result.pages[0].items[0].amountAtoms, '3000000');
  for (const field of ['authorized', 'verified', 'authentic', 'sourceComplete']) assert.equal(field in result.result, false);
});

test('FC11 a matching total and terminal marker cannot prove that the provider omitted no rows', () => {
  const input = historyFixture({ pageSize: 2 }), packet = cloneHistory(input.packet);
  packet.pages[0].items.pop();
  packet.pages[0].observation.response.rows.pop();
  packet.pages[0].page.total = 1;
  const result = restore(input, fixtureText(input.expected, packet));
  assert.equal(result.status, 'restored');
  assert.equal(result.result.rowCount, 1);
  assert.equal(result.result.sourceCoverage, 'unverified');
  const actualIds = result.result.pages.flatMap(page => page.items.map(row => row.sourceRecordId));
  assert.deepEqual(actualIds, ['source-row-one']);
  assert.deepEqual(['source-row-one', 'source-row-two'].filter(id => !actualIds.includes(id)), ['source-row-two']);
});

test('FC12 capture and restored history never become legacy participation snapshots', () => {
  const input = historyFixture(), saved = encode(input), recovered = restore(input, encoded(input));
  const binding = { round: input.expected.query.round, asset: input.expected.query.asset };
  for (const candidate of [saved, JSON.parse(saved.encoded), recovered, recovered.result, recovered.result.pages[0]]) {
    assert.throws(() => parseParticipationPage(candidate, binding));
  }
});

test('FC12 codec calls leave confirmed local balances tickets and transaction history unchanged', () => {
  const harness = participationHarness(); harness.buy();
  const before = cloneHistory(harness.ledger.read());
  const input = historyFixture(), text = encoded(input);
  assert.equal(restore(input, text).status, 'restored');
  const bad = historyFixture(); bad.packet.pages[0].items[0].amountAtoms = '1'; failure(encode(bad));
  failure(restore(input, fixtureText(input.expected, bad.packet)));
  assert.deepEqual(harness.ledger.read(), before);
});

test('FC12 codec stays pure with only the isolated fixed view consumers', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/adapters/index-participation-capture/';
  const approved = new Set(['src/adapters/index-participation-pages/index.ts',
    'src/adapters/index-source-diagnostics/index.ts', 'src/adapters/index-source-diagnostics/values.ts',
    'src/modules/foundation/context.ts', 'src/modules/foundation/validation.ts',
    'src/modules/foundation/references.ts', 'src/modules/foundation/money.ts']);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return; visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), relative);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    for (const imported of ts.preProcessFile(source).importedFiles) {
      assert.ok(imported.fileName.startsWith('.'), imported.fileName);
      const target = /\.[cm]?[jt]sx?$/.test(imported.fileName) ? imported.fileName : `${imported.fileName}.ts`;
      await visit(path.relative(root, path.resolve(root, path.dirname(relative), target)));
    }
  }
  await visit(`${prefix}index.ts`);
  assert.ok(visited.has('src/adapters/index-participation-pages/index.ts'));
  assert.ok(visited.has('src/adapters/index-source-diagnostics/values.ts'));
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      if (target === path.join(root, 'src/server/fixed-participation-view/state.ts') ||
          target === path.join(root, 'src/server/fixed-participation-view/service.ts')) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), /index-participation-capture/, target);
      }
    }
  }
  await consumers(path.join(root, 'src'));
});
