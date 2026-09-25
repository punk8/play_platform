import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('SC01 the indexing step answers the method a scheduled job actually sends', () => {
  // A scheduled job on Vercel invokes the path with a GET. A POST-only route would have been declared in
  // vercel.json, deployed, and then never called - and nothing would have reported a fault: the pages would
  // just have stayed at whatever block the last manual run reached.
  const route = source('src/app/api/platform/index/route.ts');
  assert.match(route, /export const GET = step;/);
  assert.match(route, /export const POST = step;/, 'and a person can still run it by hand');
  assert.equal(/export async function (GET|POST)\(/.test(route), false, 'one implementation, two methods');
});

test('SC02 the schedule is declared, and it points at the route that exists', () => {
  const config = JSON.parse(source('vercel.json'));
  assert.equal(Array.isArray(config.crons), true, 'a cron list');
  assert.equal(config.crons.length, 1);
  const [cron] = config.crons;
  assert.equal(cron.path, '/api/platform/index');
  // The path has to be a real route, or the schedule fires into nothing.
  assert.doesNotThrow(() => source(`src/app${cron.path}/route.ts`), 'the declared path is a route in this app');
  assert.match(cron.schedule, /^(\*|[0-9,\-/*]+)(\s+[0-9,\-/*]+){4}$/, 'five cron fields');
});

test('SC03 the secret is required, and its absence is a refusal rather than an open door', () => {
  const route = source('src/app/api/platform/index/route.ts');
  // No secret configured must mean 401, not "run it anyway because nobody set a password".
  assert.match(route, /if \(secrets\.length === 0\) return NextResponse\.json\(\{ ok: false, status: 'unauthorized' \}, \{ status: 401/);
  // Vercel's scheduler presents CRON_SECRET; without accepting it every scheduled call was a 401.
  assert.match(route, /\[process\.env\.PLATFORM_INDEXER_SECRET, process\.env\.CRON_SECRET\]/);
  // A step that could not run answers 503, so a failing job does not look like a healthy one.
  assert.match(route, /outcome\.status === 'step-reported-failure' \? 503/);
  assert.match(route, /Authorization: Bearer/, 'and the header it expects is documented');
  assert.equal(/process\.env\.PLATFORM_INDEXER_SECRET\s*\|\|/.test(route), false, 'no fallback secret');
  assert.equal(/0x[0-9a-fA-F]{40,}/.test(route), false, 'and no address or key is written into the route');
});

test('SC04 one step per call: the route never loops the indexer', () => {
  const route = source('src/app/api/platform/index/route.ts');
  const code = route.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/while\s*\(|for\s*\(/.test(code), false, 'no loop in the route');
  assert.equal((code.match(/indexStep\(/g) ?? []).length, 1, 'one step, once');
});
