import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { diagnoseSource, compareSourceObservations, readSourceDiagnostics } from '../src/adapters/index-source-diagnostics/index.ts';
import { copyDiagnosticJson, parseDiagnosticLimits } from '../src/adapters/index-source-diagnostics/values.ts';
import { diagnosticLimits as limits, diagnosticExpectation as expectation, diagnosticObservation as observation,
  diagnosticPair as pair, diagnosticFixedView as fixedView, diagnosticPoint as point, diagnosticResponse as response,
  cloneDiagnostic as clone } from './index-source-diagnostics-fixtures.mjs';

const diagnose = (value = observation(), expected = expectation(), budget = limits) => diagnoseSource(expected, value, budget);
const compare = (value = pair(), budget = limits) => compareSourceObservations(value.leftExpectation, value.leftObservation,
  value.rightExpectation, value.rightObservation, budget);
const checkError = name => error => error.name === name && !error.message.includes('private');

test('diagnostic contracts require every declared field, including explicit unknowns', () => {
  const inputPaths = [[], ['binding'], ['binding', 'scope'], ['response'], ['progress'], ['fixedView']];
  const expectationPaths = [[], ['binding'], ['binding', 'scope'], ['reference'], ['capabilities']];
  for (const [factory, paths, expectedSide] of [[observation, inputPaths, false], [expectation, expectationPaths, true]]) {
    for (const keys of paths) {
      const fields = Object.keys(keys.reduce((value, key) => value[key], factory()));
      for (const field of fields) {
        const input = clone(factory()); delete keys.reduce((value, key) => value[key], input)[field];
        assert.equal((expectedSide ? diagnose(observation(), input) : diagnose(input)).status, 'invalid', [...keys, field].join('.'));
      }
    }
  }
});

test('explicit budgets reject malformed or excessive limits without invoking a supplied reader', async () => {
  const candidates = [undefined, null, {}, { ...limits, extra: 1 }, ...[0, -1, 1.1, NaN, Infinity, '1'].map(maxBytes => ({ ...limits, maxBytes }))];
  let calls = 0;
  for (const budget of candidates) {
    const result = await readSourceDiagnostics(expectation(), async () => { calls++; return observation(); }, budget);
    assert.equal(result.status, 'invalid');
  }
  assert.equal(calls, 0);
  for (const [field, ceiling] of [['maxBytes', 65536], ['maxNodes', 10000], ['maxDepth', 16], ['maxRows', 10000]]) {
    assert.equal(diagnose(observation(), expectation(), { ...limits, [field]: ceiling + 1 }).status, 'capacity');
  }
  assert.ok(Object.isFrozen(parseDiagnosticLimits(limits)));
});

test('response status cannot conceal missing rows or contradictory error evidence', () => {
  const kinds = ['complete', 'not-ready', 'unavailable', 'query-error', 'partial-error'];
  for (const kind of kinds) for (const rows of [null, [], ['row-one']]) for (const errors of [[], ['indexing-error']]) {
    const valid = (kind === 'complete' || kind === 'partial-error') === (rows !== null) &&
      (kind === 'query-error' || kind === 'partial-error') === (errors.length > 0);
    const result = diagnose(observation({ response: { kind, rows, errors } }));
    assert.equal(result.status === 'invalid', !valid, JSON.stringify({ kind, rows, errors }));
    if (valid && kind !== 'complete') assert.equal(result.rowCount, null);
  }
  for (const patch of [{ kind: 'success' }, { errors: ['private-provider-code'] }, { rows: ['same', 'same'] }, { rows: [{ ticketCount: '2' }] }]) {
    assert.equal(diagnose(observation({ response: { ...response('complete', ['row-one']), ...patch } })).status, 'invalid');
  }
});

test('invalid mode, capability values, finality claims, timestamps and identifiers fail closed', () => {
  for (const value of [
    observation({ schemaVersion: 2 }), observation({ providerSynced: 'true' }), observation({ finality: 'finalized' }),
    observation({ observedAtMs: -1 }), observation({ observedAtMs: Number.MAX_SAFE_INTEGER + 1 }),
    observation({ progress: point({ observedAtMs: 0.1 }) }),
    observation({ fixedView: fixedView({ referenceId: 'https://private.example/key' }) }),
    observation({ fixedView: fixedView({ position: '00' }) }),
    observation({ fixedView: fixedView({ state: 'trusted' }) }),
  ]) assert.equal(diagnose(value).status, 'invalid');
  const expected = clone(expectation()); expected.binding.scope.mode = 'testnet';
  assert.equal(diagnose(observation(), expected).status, 'invalid');
  assert.equal(diagnose(observation(), expectation({ capabilities: { fixedReference: true, historical: 'supported' } })).status, 'invalid');
});

test('bounded JSON byte accounting matches exact UTF-8 JSON including keys, escapes and punctuation', () => {
  for (const value of ['plain', '"\\\n', '\ud800', '🧪', [0, true, null, 'a'], { quoted: '"', nested: { value: '🧪' } }]) {
    const byteCount = Buffer.byteLength(JSON.stringify(value));
    assert.deepEqual(copyDiagnosticJson(value, { ...limits, maxBytes: byteCount }), value);
    assert.throws(() => copyDiagnosticJson(value, { ...limits, maxBytes: byteCount - 1 }), checkError('DiagnosticCapacityError'));
  }
});

test('bounded JSON accounts for nodes and depth without treating repeated noncyclic values as cycles', () => {
  assert.deepEqual(copyDiagnosticJson({ a: [0] }, { ...limits, maxNodes: 3, maxDepth: 2 }), { a: [0] });
  assert.throws(() => copyDiagnosticJson({ a: [0] }, { ...limits, maxNodes: 2 }), checkError('DiagnosticCapacityError'));
  assert.throws(() => copyDiagnosticJson({ a: [0] }, { ...limits, maxDepth: 1 }), checkError('DiagnosticCapacityError'));
  const shared = { value: 1 }, repeated = copyDiagnosticJson([shared, shared], limits);
  assert.notEqual(repeated[0], repeated[1]);
  assert.deepEqual(repeated, [{ value: 1 }, { value: 1 }]);
  assert.equal(Object.is(copyDiagnosticJson(-0, limits), -0), false);
});

test('bounded JSON rejects accessors, hidden fields, symbols, custom iterators and custom prototypes', () => {
  let calls = 0;
  const getter = {}; Object.defineProperty(getter, 'value', { enumerable: true, get() { calls++; return 1; } });
  const hidden = {}; Object.defineProperty(hidden, 'value', { value: 1 });
  const array = [1]; array[Symbol.iterator] = () => { calls++; throw Error('private iterator'); };
  const arrayGetter = [1]; Object.defineProperty(arrayGetter, '0', { enumerable: true, get() { calls++; return 1; } });
  const inherited = Object.setPrototypeOf([1], Object.create(Array.prototype));
  const sparse = [1, 2]; delete sparse[0];
  const extra = [1]; extra.name = 'unexpected';
  for (const input of [getter, hidden, array, arrayGetter, inherited, sparse, extra, { [Symbol('secret')]: 1 }, new Date(0), new Set(), Object.create({ inherited: true })]) {
    assert.throws(() => copyDiagnosticJson(input, limits), checkError('DiagnosticInputError'));
  }
  assert.equal(calls, 0);
});

test('cycles, non-JSON values and hostile reflection exceptions cannot escape safe errors', () => {
  const cycle = {}; cycle.self = cycle;
  const thrown = new Proxy({}, { getPrototypeOf() { throw Error('private prototype'); } });
  const proxy = new Proxy({}, { ownKeys() { throw thrown; } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  for (const input of [cycle, undefined, () => 1, NaN, Infinity, 1.5, 1n, proxy, revoked.proxy]) {
    assert.throws(() => copyDiagnosticJson(input, limits), checkError('DiagnosticInputError'));
    assert.deepEqual(diagnoseSource(expectation(), input, limits), { schemaVersion: 1, executionKind: 'simulated-index-source', status: 'invalid', reason: 'invalid-input' });
  }
  assert.equal(diagnose(observation(), expectation(), proxy).status, 'invalid');
});

test('null-prototype inputs and special keys are copied without prototype mutation', () => {
  const input = JSON.parse('{"__proto__":{"polluted":true},"constructor":"value"}');
  const result = copyDiagnosticJson(input, limits);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.hasOwn(result, '__proto__'), true); assert.equal({}.polluted, undefined);
  assert.ok(Object.isFrozen(result.__proto__));
  const raw = Object.assign(Object.create(null), observation());
  assert.equal(diagnose(raw).status, 'nonempty');
});

test('diagnostic limits apply to the combined envelope and comparison rather than individual arguments only', () => {
  const expected = expectation(), observed = observation();
  const bytes = Buffer.byteLength(JSON.stringify({ expected, observed }));
  assert.equal(diagnose(observed, expected, { ...limits, maxBytes: bytes }).status, 'nonempty');
  assert.equal(diagnose(observed, expected, { ...limits, maxBytes: bytes - 1 }).status, 'capacity');
  const result = compare(pair(), { ...limits, maxBytes: bytes });
  assert.deepEqual(result, { status: 'insufficient-evidence', reason: 'input-capacity' });
});

test('a source read snapshots trusted expectations and limits before awaiting a single result', async () => {
  const expected = expectation(), budget = { ...limits }, observed = observation();
  let resolve, calls = 0;
  const pending = readSourceDiagnostics(expected, () => { calls++; return new Promise(done => { resolve = done; }); }, budget);
  expected.binding.sourceId = 'mutated-source'; expected.reference.position = '900';
  expected.capabilities.fixedReference = 'unknown'; budget.maxRows = 1;
  resolve(observed);
  const result = await pending;
  assert.equal(calls, 1); assert.equal(result.status, 'nonempty');
  assert.equal(result.binding.sourceId, 'simulated-source'); assert.equal(result.progress.state, 'observed-aligned');
  assert.equal(result.capabilities.fixedReference, 'supported');
  observed.fixedView.referenceId = 'mutated-reference';
  assert.equal(result.fixedView.referenceId, 'immutable-reference-one');
});

test('delayed old response and malformed results cannot satisfy a new trusted request', async () => {
  const expected = expectation(); expected.binding.requestId = 'new-request';
  let calls = 0;
  const result = await readSourceDiagnostics(expected, async () => { calls++; return observation(); }, limits);
  assert.equal(calls, 1); assert.equal(result.status, 'binding-mismatch');
  assert.equal((await readSourceDiagnostics(expectation(), async () => undefined, limits)).status, 'invalid');
  assert.equal((await readSourceDiagnostics(expectation(), null, limits)).status, 'invalid');
});

test('the injected reader is trusted executable code, not a sandbox for arbitrary thenables', async () => {
  let calls = 0;
  const value = observation();
  Object.defineProperty(value, 'then', { enumerable: true, get() { calls++; return undefined; } });
  assert.equal(diagnoseSource(expectation(), value, limits).status, 'invalid');
  assert.equal(calls, 0);
  // JavaScript promise assimilation precedes JSON validation at this trusted callback seam.
  const result = await readSourceDiagnostics(expectation(), () => value, limits);
  assert.equal(result.status, 'invalid'); assert.equal(calls, 1);
});

test('otherwise matching error or missing reference observations cannot establish compatibility', () => {
  for (const kind of ['not-ready', 'unavailable', 'query-error', 'partial-error']) {
    const input = pair(); input.rightObservation.response = response(kind, kind === 'partial-error' ? ['row'] : null);
    assert.equal(compare(input).status, 'insufficient-evidence');
  }
  const input = pair(); input.leftObservation.fixedView = null;
  assert.equal(compare(input).status, 'insufficient-evidence');
  assert.equal(compare({ ...pair(), rightObservation: null }).status, 'insufficient-evidence');
});

test('source comparison is symmetric and preserves explicit contradictions before unknown capabilities', () => {
  for (const patch of [{ domainId: 'domain-two' }, { referenceId: 'reference-two' }, { branchId: 'branch-two' }, { position: '101' }, { state: 'invalidated' }]) {
    const input = pair({}, { fixedView: fixedView(patch) });
    input.leftExpectation.capabilities.historical = 'unknown';
    assert.equal(compare(input).status, 'conflict');
    const reversed = { leftExpectation: input.rightExpectation, leftObservation: input.rightObservation,
      rightExpectation: input.leftExpectation, rightObservation: input.leftObservation };
    assert.deepEqual(compare(reversed), compare(input));
  }
});

test('timestamps and missing branch evidence never create freshness or finality policies', () => {
  const result = diagnose(observation({ progress: point({ branchId: null, observedAtMs: 900000 }), observedAtMs: 1 }),
    expectation({ reference: point({ observedAtMs: 0 }) }));
  assert.equal(result.progress.state, 'unknown'); assert.equal(result.progress.reason, 'missing-branch');
  assert.equal(result.observedAtMs, 1); assert.equal(result.progress.index.observedAtMs, 900000);
  assert.equal(result.finality, 'unknown');
});

test('diagnostics stay pure with only the isolated history capture and fixed view consumers', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const expected = new Set(['src/adapters/index-source-diagnostics/index.ts', 'src/adapters/index-source-diagnostics/values.ts',
    'src/modules/foundation/context.ts', 'src/modules/foundation/validation.ts']);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return; visited.add(relative);
    assert.ok(expected.has(relative), relative);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    for (const imported of ts.preProcessFile(source).importedFiles) {
      assert.ok(imported.fileName.startsWith('.'), imported.fileName);
      const dependency = path.relative(root, path.resolve(root, path.dirname(relative), imported.fileName + '.ts'));
      await visit(dependency);
    }
  }
  await visit('src/adapters/index-source-diagnostics/index.ts'); assert.deepEqual(visited, expected);
  async function checkConsumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.join(root, 'src/adapters/index-source-diagnostics')) continue;
      if (target === path.join(root, 'src/adapters/index-participation-pages')) continue;
      if (target === path.join(root, 'src/adapters/index-participation-capture/index.ts')) continue;
      if (target === path.join(root, 'src/server/fixed-participation-view/config.ts') ||
          target === path.join(root, 'src/server/fixed-participation-view/state.ts')) continue;
      if (target === path.join(root, 'src/server/bounded-technical-task/config.ts')) continue;
      if (entry.isDirectory()) await checkConsumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) assert.doesNotMatch(await readFile(target, 'utf8'), /index-source-diagnostics/, target);
    }
  }
  await checkConsumers(path.join(root, 'src'));
});
