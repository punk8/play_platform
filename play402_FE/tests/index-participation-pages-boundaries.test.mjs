import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { validateParticipationPages } from '../src/adapters/index-participation-pages/index.ts';
import { historyFixture, cloneHistory } from './index-participation-pages-fixtures.mjs';

const ceilings = Object.freeze({ maxBytes: 65536, maxNodes: 10000, maxDepth: 16,
  maxPages: 10000, maxRowsPerPage: 10000, maxRows: 10000 });
const statuses = new Set(['invalid', 'capacity', 'binding-mismatch', 'source-error',
  'conflict', 'insufficient-evidence', 'invalid-row', 'invalid-page-chain']);
const validate = ({ expected, packet, limits }) => validateParticipationPages(expected, packet, limits);

function safeFailure(result, status) {
  assert.ok(statuses.has(result.status), result.status);
  if (status !== undefined) assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result).sort(), ['executionKind', 'reason', 'schemaVersion', 'status']);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-participation-history');
  assert.equal(typeof result.reason, 'string');
  assert.match(result.reason, /^[a-z][a-z-]*$/);
  assert.doesNotMatch(JSON.stringify(result), /private|provider\.example|sensitive/);
  assert.ok(Object.isFrozen(result));
}

function dimensions(value, depth = 0) {
  let nodes = 1, maxDepth = depth;
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) {
      const measured = dimensions(child, depth + 1);
      nodes += measured.nodes;
      maxDepth = Math.max(maxDepth, measured.maxDepth);
    }
  }
  return { nodes, maxDepth };
}

function assertDeepFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertDeepFrozen(child);
}

function assertDeepUnfrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), false);
  for (const child of Object.values(value)) assertDeepUnfrozen(child);
}

function ordinaryPaths(value, current = []) {
  if (value === null || typeof value !== 'object') return [];
  const own = Array.isArray(value) ? [] : Object.keys(value).map(key => [...current, key]);
  return own.concat(Object.entries(value).flatMap(([key, child]) => ordinaryPaths(child, [...current, key])));
}

function atPath(value, keys) { return keys.reduce((current, key) => current[key], value); }

test('participation batches require all declared fields even when explicit values are unknown', () => {
  const original = historyFixture();
  for (const side of ['expected', 'packet']) {
    for (const keys of ordinaryPaths(original[side])) {
      const input = cloneHistory(original);
      delete atPath(input[side], keys.slice(0, -1))[keys.at(-1)];
      assert.notEqual(validate(input).status, 'checked', `${side}.${keys.join('.')}`);
    }
  }
});

test('participation budgets require six explicit positive safe integers and reject excessive ceilings', () => {
  const original = historyFixture();
  const candidates = [undefined, null, {}, [], { ...original.limits, private: 1 }];
  for (const field of Object.keys(ceilings)) {
    const omitted = { ...original.limits }; delete omitted[field]; candidates.push(omitted);
    for (const value of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null, true]) {
      candidates.push({ ...original.limits, [field]: value });
    }
  }
  for (const limits of candidates) safeFailure(validateParticipationPages(original.expected, original.packet, limits), 'invalid');
  for (const [field, ceiling] of Object.entries(ceilings)) {
    safeFailure(validate({ ...original, limits: { ...original.limits, [field]: ceiling + 1 } }), 'capacity');
  }
  assert.equal(validate({ ...original, limits: { ...ceilings } }).status, 'checked');
});

test('participation byte capacity applies exactly to the combined expected and packet JSON envelope', () => {
  const input = historyFixture();
  const maxBytes = Buffer.byteLength(JSON.stringify({ expected: input.expected, packet: input.packet }));
  assert.equal(validate({ ...input, limits: { ...input.limits, maxBytes } }).status, 'checked');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxBytes: maxBytes - 1 } }), 'capacity');
  assert.ok(maxBytes > Buffer.byteLength(JSON.stringify(input.expected)));
  assert.ok(maxBytes > Buffer.byteLength(JSON.stringify(input.packet)));
});

test('participation envelope byte limits count UTF-8 asset text JSON escapes and punctuation exactly', () => {
  for (const symbol of ['U-🧪', 'U-"\\', 'U-\ud800']) {
    const input = cloneHistory(historyFixture());
    input.expected.query.asset.symbol = symbol;
    for (const page of input.packet.pages) page.query.asset.symbol = symbol;
    const maxBytes = Buffer.byteLength(JSON.stringify({ expected: input.expected, packet: input.packet }));
    assert.equal(validate({ ...input, limits: { ...input.limits, maxBytes } }).status, 'checked');
    safeFailure(validate({ ...input, limits: { ...input.limits, maxBytes: maxBytes - 1 } }), 'capacity');
  }
});

test('participation node and depth capacities include both inputs and the envelope at depth zero', () => {
  const input = historyFixture();
  const { nodes: maxNodes, maxDepth } = dimensions({ expected: input.expected, packet: input.packet });
  assert.equal(validate({ ...input, limits: { ...input.limits, maxNodes, maxDepth } }).status, 'checked');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxNodes: maxNodes - 1 } }), 'capacity');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxDepth: maxDepth - 1 } }), 'capacity');
});

test('a large trusted progress reference is not duplicated into the metadata comparison input budget', () => {
  for (const digits of [16000, 34000]) {
    const input = historyFixture();
    input.expected.reference.position = '1'.repeat(digits);
    const envelope = { expected: input.expected, packet: input.packet };
    const maxBytes = Buffer.byteLength(JSON.stringify(envelope));
    const { nodes: maxNodes, maxDepth } = dimensions(envelope);
    assert.ok(maxBytes <= ceilings.maxBytes);
    const result = validate({ ...input, limits: { ...input.limits, maxBytes, maxNodes, maxDepth } });
    assert.equal(result.status, 'checked');
    assert.equal(result.pages[1].diagnostic.progress.reference.position, input.expected.reference.position);
    assert.equal(result.pages[1].diagnostic.progress.state, 'observed-behind');
    safeFailure(validate({ ...input, limits: { ...input.limits, maxBytes: maxBytes - 1 } }), 'capacity');
  }
});

test('participation page and aggregate row capacities are exact and do not silently truncate', () => {
  const input = historyFixture();
  const maxPages = input.packet.pages.length;
  const maxRows = input.packet.pages.reduce((total, page) => total + page.items.length, 0);
  assert.ok(maxPages > 1); assert.ok(maxRows > 1);
  assert.equal(validate({ ...input, limits: { ...input.limits, maxPages, maxRows } }).status, 'checked');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxPages: maxPages - 1 } }), 'capacity');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxRows: maxRows - 1 } }), 'capacity');
});

test('participation per-page row capacity applies to a valid multi-row terminal page without truncation', () => {
  const input = historyFixture({ pageSize: 2 });
  assert.equal(input.packet.pages.length, 1);
  assert.equal(input.packet.pages[0].items.length, 2);
  assert.equal(validate({ ...input, limits: { ...input.limits, maxRowsPerPage: 2 } }).status, 'checked');
  safeFailure(validate({ ...input, limits: { ...input.limits, maxRowsPerPage: 1 } }), 'capacity');
});

test('participation row account round rule and asset cannot escape the trusted query binding', () => {
  for (const field of ['accountId', 'roundId', 'ruleVersion', 'assetId']) {
    const input = historyFixture();
    input.packet.pages[1].items[0][field] = 'different-identity';
    safeFailure(validate(input));
  }
});

test('participation query reference kinds origins and numeric precision remain runtime validated', () => {
  for (const [keys, value] of [
    [['viewer', 'kind'], 'wallet'], [['round', 'kind'], 'chain-round'],
    [['asset', 'kind'], 'token'], [['asset', 'origin'], 'on-chain'],
    [['asset', 'decimals'], -1], [['asset', 'decimals'], 1.5], [['asset', 'decimals'], 256],
    [['scope', 'mode'], 'testnet'], [['scope', 'scenarioRevision'], 0.5],
  ]) {
    const input = historyFixture();
    for (const query of [input.expected.query, ...input.packet.pages.map(page => page.query)]) {
      atPath(query, keys.slice(0, -1))[keys.at(-1)] = value;
    }
    safeFailure(validate(input), 'invalid');
  }
});

test('participation data accessors including then are rejected without invocation', () => {
  let calls = 0;
  for (const side of ['expected', 'packet', 'limits']) {
    const input = cloneHistory(historyFixture());
    const key = Object.keys(input[side])[0];
    Object.defineProperty(input[side], key, { enumerable: true, get() { calls++; throw Error('private accessor'); } });
    safeFailure(validate(input), 'invalid');
  }
  const input = cloneHistory(historyFixture());
  Object.defineProperty(input.packet, 'then', { enumerable: true, get() { calls++; return undefined; } });
  safeFailure(validate(input), 'invalid');
  const arrayInput = cloneHistory(historyFixture());
  Object.defineProperty(arrayInput.packet.pages, '0', { enumerable: true, get() { calls++; return null; } });
  safeFailure(validate(arrayInput), 'invalid');
  assert.equal(calls, 0);
});

test('participation inputs reject hidden fields symbols custom iterators and nonordinary arrays', () => {
  let calls = 0;
  const mutations = [
    input => Object.defineProperty(input.packet, 'private', { value: 1 }),
    input => { input.expected[Symbol('private')] = 1; },
    input => { input.limits[Symbol('private')] = 1; },
    input => { input.packet.pages[Symbol.iterator] = () => { calls++; throw Error('private iterator'); }; },
    input => Object.setPrototypeOf(input.packet.pages, Object.create(Array.prototype)),
    input => { delete input.packet.pages[0]; },
    input => { input.packet.pages.extra = 'private'; },
    input => Object.setPrototypeOf(input.packet, { private: true }),
  ];
  for (const mutate of mutations) {
    const input = cloneHistory(historyFixture()); mutate(input); safeFailure(validate(input), 'invalid');
  }
  assert.equal(calls, 0);
});

test('participation cycles non-JSON values and arbitrary exceptions remain safe data failures', () => {
  const cyclic = {}; cyclic.self = cyclic;
  const throwingValue = new Proxy({}, { getPrototypeOf() { throw Error('private thrown prototype'); } });
  const hostile = new Proxy({}, { ownKeys() { throw throwingValue; } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  for (const value of [undefined, null, false, 1.5, NaN, Infinity, 1n, () => 1, new Date(0), new Set(), cyclic, hostile, revoked.proxy]) {
    const input = historyFixture();
    safeFailure(validateParticipationPages(value, input.packet, input.limits), 'invalid');
    safeFailure(validateParticipationPages(input.expected, value, input.limits), 'invalid');
  }
  const input = historyFixture();
  safeFailure(validateParticipationPages(input.expected, input.packet, hostile), 'invalid');
});

test('participation reflection handling does not claim a sandbox for proxy traps', () => {
  let calls = 0;
  const input = historyFixture();
  const packet = new Proxy(input.packet, { ownKeys() { calls++; throw Error('private provider.example'); } });
  safeFailure(validate({ ...input, packet }), 'invalid');
  assert.equal(calls, 1);
});

test('participation null-prototype data is accepted but unexpected special keys cannot mutate prototypes', () => {
  function toNullPrototype(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(toNullPrototype);
    return Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, child]) => [key, toNullPrototype(child)])));
  }
  assert.equal(validate(toNullPrototype(historyFixture())).status, 'checked');
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const input = cloneHistory(historyFixture());
    Object.defineProperty(input.packet, key, { value: { polluted: true }, enumerable: true });
    safeFailure(validate(input), 'invalid');
    assert.equal({}.polluted, undefined);
  }
});

test('participation success recursively freezes detached outputs without changing input ownership', () => {
  const input = cloneHistory(historyFixture());
  const inputBefore = JSON.stringify(input);
  const result = validate(input);
  assert.equal(result.status, 'checked');
  assertDeepFrozen(result);
  assert.equal(JSON.stringify(input), inputBefore);
  assertDeepUnfrozen(input);
  const outputBefore = JSON.stringify(result);
  input.packet.pages[0].items[0].amountAtoms = '999';
  input.packet.pages.length = 0;
  input.expected.captureId = 'changed-capture';
  input.limits.maxRows = 1;
  assert.equal(JSON.stringify(result), outputBefore);
  assert.throws(() => { result.pages.length = 0; }, TypeError);
});

test('participation failures leave all caller data unchanged and never include partial pages or rows', () => {
  const original = historyFixture();
  const cases = [
    input => { input.packet.pages[1].items[0].amountAtoms = 'private-value'; },
    input => { input.packet.pages[0].items.push(cloneHistory(input.packet.pages[0].items[0])); },
    input => { input.packet.pages.pop(); },
    input => { input.limits.maxRows = 1; },
  ];
  for (const mutate of cases) {
    const input = cloneHistory(original); mutate(input);
    const before = JSON.stringify(input);
    safeFailure(validate(input));
    assert.equal(JSON.stringify(input), before);
    assertDeepUnfrozen(input);
  }
});

test('participation validation retains no state across failed successful or independently copied calls', () => {
  const original = historyFixture();
  const first = validate(original); assert.equal(first.status, 'checked');
  const broken = cloneHistory(original); broken.packet.pages.pop(); safeFailure(validate(broken));
  const second = validate(cloneHistory(original));
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  assert.notEqual(second.pages, first.pages);
  assert.notEqual(second.pages[0].items, first.pages[0].items);
});

test('participation implementation retains pure validation dependencies and only the planned isolated capture consumer', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const modulePrefix = 'src/adapters/index-participation-pages/';
  const approved = new Set(['src/adapters/index-source-diagnostics/index.ts', 'src/adapters/index-source-diagnostics/values.ts',
    'src/modules/foundation/context.ts', 'src/modules/foundation/validation.ts',
    'src/modules/foundation/references.ts', 'src/modules/foundation/money.ts']);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return; visited.add(relative);
    assert.ok(relative.startsWith(modulePrefix) || approved.has(relative), relative);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    for (const imported of ts.preProcessFile(source).importedFiles) {
      assert.ok(imported.fileName.startsWith('.'), imported.fileName);
      const dependency = path.relative(root, path.resolve(root, path.dirname(relative), imported.fileName + '.ts'));
      await visit(dependency);
    }
  }
  await visit(modulePrefix + 'index.ts');
  assert.ok(visited.has('src/adapters/index-source-diagnostics/index.ts'));
  assert.ok(visited.has('src/adapters/index-source-diagnostics/values.ts'));
  async function checkConsumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, modulePrefix)) continue;
      if (target === path.join(root, 'src/adapters/index-participation-capture/index.ts')) continue;
      if (entry.isDirectory()) await checkConsumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), /index-participation-pages/, target);
      }
    }
  }
  await checkConsumers(path.join(root, 'src'));
});
