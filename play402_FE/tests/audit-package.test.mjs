import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const pack = readFileSync(new URL('../../AUDIT-PACKAGE.md', import.meta.url), 'utf8');

test('AP01 the scope table still matches the contracts on disk', async () => {
  // A scope table that drifts from the tree is worse than no scope table: an auditor reviews what it names
  // and the hashes make that checkable, so the check has to run.
  const { stdout } = await run('python3', ['play402_FE/verification/check-audit-scope.py'], { cwd: root });
  assert.match(stdout, /55 rows checked, 0 problems/, stdout);
});

test('AP02 the pack says what it is, and does not call itself an audit', async () => {
  assert.match(pack, /developer self-check, adversarial in\nintent, by a single executor/);
  assert.match(pack, /it is not an audit and does not substitute for one/);
  // It must also name the largest limitation rather than bury it.
  assert.match(pack, /One executor, no second reviewer/);
});

test('AP03 every figure a reader would check is reproducible from a command in the pack', () => {
  for (const command of ['forge test', 'forge coverage', 'tsx --test tests/\\*.test.mjs', 'npm run test:postgres']) {
    assert.match(pack, new RegExp(command), `the pack says how to reproduce: ${command}`);
  }
  // Counts that would otherwise rot silently.
  assert.match(pack, /509 passing, 18 skipped/);
  assert.match(pack, /# 18 passing/, 'and the fork suites, which need their RPCs');
  // The off-chain suites rot the same way: this one said 1,202 for three cards after it stopped being true.
  assert.match(pack, /1,252 passing/, 'the play402_FE suite size is stated');
  assert.match(pack, /# 128 passing/, 'and the playpot one');
  assert.match(pack, /100\.00% \(3054\/3054\)/, 'the coverage total is stated, not rounded away');
  assert.match(pack, /99\.13% \(795\/802\)/, 'and branches, which is the number that matters');
  // Unanchored, `lib` also matched src/platform/lib/ and three libraries left the report without a word.
  assert.match(pack, /--no-match-coverage '\^\(script\|lib\|test\)\/'/, 'the coverage filter is anchored');
});

test('AP04 the pack points at its own weakest spot rather than averaging it away', () => {
  // With every reachable arm covered, the weakest spot is no longer a percentage, and the pack has to say where
  // a reviewer's time goes instead, and why.
  const coverage = pack.slice(pack.indexOf('## 8. Coverage'), pack.indexOf('## 9. '));
  assert.match(coverage, /\*\*Where it is weakest now is not a number\.\*\*/);
  assert.match(coverage, /The market integration[\s\S]*\*\*Start here\.\*\*/, 'a reviewer is sent to the market code first');
  assert.match(coverage, /`SeatController\.sol` at 84\.62% \(22\/26\)/, 'the gap it used to name stays on the record, with where it went');
  // The recurring-bug section is the point of the document.
  assert.match(pack, /A reservation taken at the wrong moment — found four times/);
  assert.match(pack, /Assume there is a fifth/);
  // The second recurring shape, found while closing the two weakest contracts.
  assert.match(pack, /A skipped zero is invisible to every assertion on amounts — found three times/);
  assert.match(pack, /Assume there is a fourth/);
});

test('AP05 the pack is English throughout, like every other implementation file', () => {
  assert.equal(/\p{Script=Han}/u.test(pack), false);
});

// One row per mutation id, in every mutation log under output/. The first line of a log is its title and
// names the card, which can look like an id ("K1-1 mutation checks"), so it is not counted.
const ID = /^\s*(?:\|\s*)?(?:KILLED|SURVIVED|CAUGHT)?\s*\|?\s*([A-Z]{1,3}[0-9]{1,3})\b/;

function countMutations() {
  const out = new URL('../../output/', import.meta.url);
  let mutations = 0;
  let folders = 0;
  for (const folder of readdirSync(out, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const dir = new URL(`${folder.name}/`, out);
    const logs = readdirSync(dir).filter((f) => /mutation/i.test(f) && /\.(txt|md)$/.test(f));
    if (logs.length === 0) continue;
    folders += 1;
    for (const log of logs) {
      const ids = new Set();
      readFileSync(new URL(log, dir), 'utf8').split('\n').slice(1).forEach((line) => {
        const found = ID.exec(line);
        if (found) ids.add(found[1]);
      });
      mutations += ids.size;
    }
  }
  return { mutations, folders };
}

test('AP06 the mutation total is re-derived from the logs, not taken from the sentence', () => {
  // The figure this replaced said 278 across 17 folders. It was an undercount that nothing checked:
  // three folders keep their log as `mutations.md`, and a claim nobody recomputes is a claim that rots.
  const { mutations, folders } = countMutations();
  const stated = /\*\*(\d+) mutations\*\* are recorded in\nmachine-readable logs across (\d+) evidence folders/.exec(pack);
  assert.ok(stated, 'the pack states a mutation total and a folder count');
  assert.equal(Number(stated[1]), mutations, `the pack says ${stated[1]}, the logs hold ${mutations}`);
  assert.equal(Number(stated[2]), folders, `the pack says ${stated[2]} folders, there are ${folders}`);
});

test('AP07 the contract suite runs every statement of every test: dynamic test linking stays off', () => {
  // Foundry 1.8 turns it on by default. It then compiles some `new C(...)` in a test as a `vm.deployCode` call, and an
  // expected revert on that call ends the whole test as a pass. BB19 ran one of its eight cases, and RR10 one of its two
  // guards and neither assertion, both green, until a mutation of the ledger's zero check survived (2026-09-23).
  const toml = readFileSync(new URL('../../x402/foundry.toml', import.meta.url), 'utf8');
  const profile = toml.slice(toml.indexOf('[profile.default]'), toml.indexOf('[profile.ci]'));
  assert.match(profile, /^dynamic_test_linking = false$/m);
});
