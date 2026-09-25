import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { BEACON_ID } from '../src/adapters/drand-round-planner/index.ts';
import { KNOWN_RELAY_HOSTS } from '../src/adapters/drand-relay-transport/index.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const TRANSPORT = 'src/adapters/drand-relay-transport/';
const STEP = 'src/adapters/drand-fulfilment-step/';
const HANDLER = 'src/adapters/drand-cron-handler/';
const FOUNDATION = [
  'src/modules/foundation/context.ts',
  'src/modules/foundation/money.ts',
  'src/modules/foundation/references.ts',
  'src/modules/foundation/validation.ts',
];
const TRANSPORT_DEPENDENCIES = new Set(FOUNDATION);
const STEP_DEPENDENCIES = new Set([...FOUNDATION, 'src/adapters/mock/values.ts', 'src/adapters/drand-round-planner/index.ts']);
const HANDLER_DEPENDENCIES = new Set([...STEP_DEPENDENCIES, `${STEP}index.ts`, 'src/modules/foundation/digest.ts']);
const DIGEST_HELPERS = new Set(['src/adapters/mock/values.ts', 'src/modules/foundation/digest.ts']);
const OFFICIAL_HOSTS = ['api.drand.sh', 'api2.drand.sh', 'api3.drand.sh', 'drand.cloudflare.com'];

async function resolveImport(fromRelative, fileName) {
  const base = path.resolve(root, path.dirname(fromRelative), fileName);
  if (/\.[cm]?[jt]sx?$/.test(fileName)) return path.relative(root, base);
  try {
    if ((await stat(base)).isDirectory()) return path.relative(root, path.join(base, 'index.ts'));
  } catch {
    // Not a directory: fall through to the file form.
  }
  return path.relative(root, `${base}.ts`);
}

async function closure(prefix, approved, extra) {
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unreviewed dependency of ${prefix}: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\.(?:floor|round|ceil|trunc|pow)\s*\(/, 'no floating-point rounding');
      assert.doesNotMatch(source, /\b(?:eval|parseInt|parseFloat|Number)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      assert.doesNotMatch(source, /\b(?:retry|retries|backoff|schedule|cron\.|interval|localStorage|persist|winner|payout)\b/i);
      extra(source, relative);
    }
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.ok(DIGEST_HELPERS.has(relative), `node:crypto outside the reviewed digest helpers: ${relative}`);
        assert.match(source, /import\s*\{\s*createHash\s*\}\s*from\s*['"]node:crypto['"]/);
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), `Unreviewed external dependency: ${imported.fileName}`);
      await visit(await resolveImport(relative, imported.fileName));
    }
  }
  await visit(`${prefix}index.ts`);
  for (const file of approved) assert.ok(visited.has(file), `Expected reviewed dependency of ${prefix}: ${file}`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed file: ${entry.name}`);
    assert.equal(entry.isDirectory(), false, 'Nested modules are not permitted.');
  }
  return visited;
}

async function consumers(pattern, allowed) {
  const skip = allowed.map(item => path.resolve(root, item));
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (skip.includes(target)) continue;
      if (entry.isDirectory()) await walk(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await walk(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
}

test('FX01 the relay transport calls only the injected fetch, only over https to the allowlisted hosts, with a timeout signal', async () => {
  await closure(TRANSPORT, TRANSPORT_DEPENDENCIES, source => {
    assert.doesNotMatch(source, /\bglobalThis\.fetch\b|\bwindow\b|\bself\b/, 'the fetch implementation is injected, never picked up ambiently');
    assert.doesNotMatch(source, /http:\/\//, 'plain http is never built');
    for (const match of source.match(/https:\/\/[^'"`\s)]*/g) ?? []) {
      assert.ok(match === 'https://${host}' || OFFICIAL_HOSTS.some(host => match === `https://${host}`), `unexpected origin literal: ${match}`);
    }
    assert.match(source, /AbortSignal\.timeout\(/, 'per-attempt timeout without timers');
    assert.match(source, /redirect: 'error'/);
    assert.match(source, /\/v2\/beacons\/\$\{BEACON_PATH\}\/rounds\//);
    assert.doesNotMatch(source, /drand-round-planner|planTarget|validateBeaconResponse|DrandPlannerError/);
    assert.doesNotMatch(source, /\bconsole\./);
  });
  assert.deepEqual([...KNOWN_RELAY_HOSTS], OFFICIAL_HOSTS);
  const source = await readFile(path.join(root, `${TRANSPORT}index.ts`), 'utf8');
  assert.match(source, new RegExp(`const BEACON_PATH = '${BEACON_ID}'`), 'the beacon path is the planner beacon id');
});

test('FX02 the fulfilment step is straight-line: one fetch, one submission, errors caught without being bound', async () => {
  await closure(STEP, STEP_DEPENDENCIES, source => {
    assert.doesNotMatch(source, /\b(?:while|for|do)\s*[({]/, 'no loop');
    assert.match(source, /await transport\(binding\.targetRound\);\n\s*\} catch \{/, 'the transport error is caught without being bound');
    assert.match(source, /await submit\(request\);\n\s*\} catch \{/, 'the submit error is caught without being bound');
    assert.doesNotMatch(source, /drand-relay-transport|createRelayTransport|drand-draw-rehearsal|drand-beacon-task/);
    assert.doesNotMatch(source, /https?:\/\//);
  });
});

test('FX03 the cron handler checks the secret by digest, reads pending once, and steps at most once', async () => {
  await closure(HANDLER, HANDLER_DEPENDENCIES, source => {
    assert.doesNotMatch(source, /\bwhile\s*\(/);
    assert.equal((source.match(/\bfor\s*\(/g) ?? []).length, 1, 'one pass over the pending list to find the first due binding');
    assert.match(source, /await listPending\(\);\n\s*\} catch \{/, 'the pending error is caught without being bound');
    assert.match(source, /sha256Hex\(/, 'the secret comparison goes through digests');
    assert.doesNotMatch(source, /drand-round-planner|timeOf|planTarget|validateBeaconResponse|DrandPlannerError/);
    assert.doesNotMatch(source, /drand-relay-transport|drand-draw-rehearsal|drand-beacon-task/);
    assert.doesNotMatch(source, /https?:\/\/|\bRequest\b|\bResponse\b|NextResponse|headers\.get/, 'no HTTP framework surface');
    assert.doesNotMatch(source, /process\.env|import\.meta\.env/);
  });
});

test('FX04 consumers: only the platform operator uses the transport, the handler and the operator the step, nothing the handler', async () => {
  // The platform operator's beacon job is the production consumer these two were built for: it fetches the drand
  // round through the transport and submits it through the step. It is named here, and nothing else is allowed.
  const OPERATOR = 'src/adapters/platform-operator/chain.ts';
  await consumers(/drand-relay-transport|createRelayTransport|DrandRelayTransportError|KNOWN_RELAY_HOSTS/, [TRANSPORT, OPERATOR]);
  await consumers(/drand-fulfilment-step|runFulfilmentStep|dueAtSeconds|DrandFulfilmentStepError/, [STEP, HANDLER, OPERATOR]);
  await consumers(/drand-cron-handler|handleBeaconCron|DrandCronHandlerError/, [HANDLER]);
  for (const untouched of ['src/adapters/drand-draw-rehearsal/index.ts', 'src/adapters/drand-beacon-task/index.ts', 'src/adapters/drand-round-planner/index.ts']) {
    assert.doesNotMatch(await readFile(path.join(root, untouched), 'utf8'), /relay-transport|fulfilment|cron/i, `${untouched} is unchanged by this batch`);
  }
});
