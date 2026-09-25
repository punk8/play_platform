import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import {
  DEFERRED, DEPLOYER_ACTS, GRANTS, LIBRARIES, ONE_WAY, PENDING, PREREQUISITES, REFERENCE_PLAN, RunbookError, STEPS,
  accountedFor, deploymentOrder,
} from './platform-rehearsal/runbook.ts';
import { FIELDS } from './platform-rehearsal/deploy/params.ts';

const x402 = fileURLToPath(new URL('../../x402/', import.meta.url));

function contractsOnDisk() {
  const found = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!name.endsWith('.sol')) continue;
      const rel = `src/${relative(join(x402, 'src'), path)}`;
      if (rel.includes('/interfaces/')) continue;
      found.push(rel);
    }
  })(join(x402, 'src'));
  return found.sort();
}

test('RB01 the order is computed from the dependencies, and it is a valid one', () => {
  const ordered = deploymentOrder();
  assert.equal(ordered.length, STEPS.length, 'every step is placed');
  assert.deepEqual(ordered.map(step => step.key), STEPS.map(step => step.key), 'the plan order is itself a valid order');
  const seen = new Set(PREREQUISITES.map(step => step.key));
  const parentOf = new Map(REFERENCE_PLAN.deployments.flatMap(d => d.children.map(c => [c.key, d.key])));
  for (const step of ordered) {
    for (const need of step.needs) {
      assert.ok(seen.has(need) || seen.has(parentOf.get(need)), `${step.key} needs ${need}, which is not deployed yet at that point`);
    }
    seen.add(step.key);
  }
});

test('RB02 a cycle or a missing dependency is refused, not silently reordered', () => {
  assert.throws(
    () => deploymentOrder([
      { key: 'a', contract: 'src/A.sol', stage: 'k1', needs: ['b'], why: '' },
      { key: 'b', contract: 'src/B.sol', stage: 'k1', needs: ['a'], why: '' },
    ]),
    e => e instanceof RunbookError && e.code === 'CYCLE',
  );
  assert.throws(
    () => deploymentOrder([{ key: 'a', contract: 'src/A.sol', stage: 'k1', needs: ['nothing'], why: '' }]),
    e => e instanceof RunbookError && e.code === 'UNKNOWN_DEPENDENCY',
  );
  assert.throws(
    () => deploymentOrder([
      { key: 'a', contract: 'src/A.sol', stage: 'k1', needs: [], why: '' },
      { key: 'a', contract: 'src/B.sol', stage: 'k1', needs: [], why: '' },
    ]),
    e => e instanceof RunbookError && e.code === 'DUPLICATE_KEY',
  );
});

test('RB03 every contract with logic is accounted for, or the plan is incomplete and says so', () => {
  // A deployment plan that quietly omits a contract is the failure mode this test exists for.
  const accounted = accountedFor();
  const excluded = new Set(['src/Play402.sol']); // named out of scope in AUDIT-PACKAGE.md, with the reason
  const missing = contractsOnDisk().filter(rel => !accounted.has(rel) && !excluded.has(rel));
  assert.deepEqual(missing, [], `not in the runbook: ${missing.join(', ')}`);
});

test('RB03b a library listed as never deployed really has nothing to deploy', () => {
  // Checked against the source, not taken on the plan's word: a library with an external or public function
  // needs a deployed address and a link step, and calling it "inlined" would be wrong.
  assert.equal(LIBRARIES.length, 6);
  for (const { contract } of LIBRARIES) {
    const source = readFileSync(join(x402, contract), 'utf8');
    assert.match(source, /^library /m, `${contract} is a library`);
    const exposed = [...source.matchAll(/function\s+\w+\s*\([^)]*\)\s*([^{;]*)/g)]
      .map(match => match[1])
      .filter(modifiers => /\b(public|external)\b/.test(modifiers));
    assert.deepEqual(exposed, [], `${contract} has no public or external function, so nothing is deployed or linked`);
  }
});

test('RB04 every contract a constructor creates is named, and never deployed separately', () => {
  // Read from the source, not from the plan's word: every `new X(` inside a constructor of a deployed contract.
  const createdInSource = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!name.endsWith('.sol')) continue;
      const source = readFileSync(path, 'utf8');
      const constructor = source.match(/constructor\([\s\S]*?\n    }\n/);
      for (const match of (constructor?.[0] ?? '').matchAll(/= new (\w+)\(/g)) createdInSource.push(match[1]);
    }
  })(join(x402, 'src'));
  const createdInPlan = STEPS.flatMap(step => step.creates ?? []).map(path => path.split('/').pop().replace('.sol', ''));
  assert.deepEqual(createdInPlan.sort(), createdInSource.sort(), 'the plan knows every contract a constructor creates');
  assert.equal(createdInPlan.length, 10);
  for (const contract of STEPS.flatMap(step => step.creates ?? [])) {
    assert.equal(STEPS.some(step => step.contract === contract), false, `${contract} must not also be a step`);
  }
  const act = ONE_WAY.find(item => item.act === 'constructor');
  assert.match(act.ifWrong, /orphaned instance/);
});

test('RB05 an address a constructor names before it exists is predicted, and nothing else is', () => {
  const named = STEPS.filter(step => step.names).map(step => `${step.key}->${step.names.join(',')}`).sort();
  assert.deepEqual(named, ['playAllocation->playSeason', 'pot->rewardReserve', 'rounds->dailypotReceiver']);
  const nonce = new Map(REFERENCE_PLAN.deployments.map(d => [d.key, d.nonce]));
  assert.ok(nonce.get('rewardReserve') > nonce.get('pot'), 'the genesis table names the reward reserve, deployed after the token');
  assert.ok(nonce.get('playSeason') > nonce.get('playAllocation'), 'the PLAY table names the season contract, deployed after it');
  // Dailypot's receiver is the registry's first creation, made by the governance batch after the round contract exists.
  assert.ok(REFERENCE_PLAN.governanceCalls.some(call => call.key === 'registry.register'));
});

test('RB06 every one-way act says what it costs to get wrong', () => {
  assert.ok(ONE_WAY.length >= 6);
  for (const item of ONE_WAY) {
    assert.ok(item.act.length > 0 && item.on.length > 0);
    assert.ok(item.why.length > 10, `${item.act} says why`);
    assert.ok(item.ifWrong.length > 20, `${item.act} says what it costs if it is wrong`);
  }
  // The two that would end the deployment are named.
  const acts = ONE_WAY.map(item => item.act);
  assert.ok(acts.includes('setIssuanceController'));
  assert.ok(acts.includes('initialiseGuard'));
});

test('RB07 the deployer ends holding nothing: every role goes somewhere named', () => {
  for (const grant of GRANTS) {
    assert.ok(grant.role.length > 0 && grant.on.length > 0 && grant.to.length > 0);
    assert.ok(grant.why.length > 10, `${grant.role} says why`);
    assert.equal(/deployer/i.test(grant.to), false, `${grant.role} must not end up with the deployer`);
  }
  // The split that makes a single-signature publisher key acceptable: on every contract, one proposes, the Safe confirms.
  for (const on of ['rootManager', 'partnerManager', 'nav']) {
    assert.ok(GRANTS.some(g => g.on === on && g.role === 'PUBLISHER_ROLE' && /publisher key/.test(g.to)), `${on} publisher`);
    assert.ok(GRANTS.some(g => g.on === on && g.role === 'CONFIRMER_ROLE' && g.to === 'the Safe'), `${on} confirmer`);
  }
  // The six roles the hand-written runbook missed are all granted now.
  for (const role of ['PRICE_ROLE', 'PROGRAM_ROLE', 'QUOTER_ROLE', 'STRATEGIST_ROLE', 'BUDGET_ROLE', 'EXECUTOR_ROLE']) {
    assert.ok(GRANTS.some(g => g.role === role), `${role} is granted`);
  }
  assert.ok(GRANTS.some(g => g.role === 'RELEASER_ROLE' && g.on === 'rewardReserve' && g.to === '`rootManager`'), 'RELEASER goes to the root manager that calls release');
  assert.equal(DEPLOYER_ACTS.length, 4);
});

test('RB08 what cannot be deployed yet is listed with the reason, and every pending input is listed', () => {
  // The three parts of one Stock Token instrument: deployed together, per instrument, once it is verified.
  assert.deepEqual(DEFERRED.map(item => item.contract), [
    'src/platform/StockTokenLPAdapter.sol',
    'src/platform/oracles/ChainlinkStockTokenOracle.sol',
    'src/platform/venues/UniswapV3StockTokenVenue.sol',
  ]);
  assert.match(DEFERRED[0].why, /verified item by item/);
  for (const item of DEFERRED.slice(1)) assert.match(item.why, /verified|per Stock Token/);
  const listed = PENDING.map(item => item.name).join(' ');
  for (const field of FIELDS) assert.ok(listed.includes(`\`${field.path}\``), `${field.path} is in the pending table`);
  for (const input of PENDING) {
    assert.ok(input.neededBy.length > 0, `${input.name} says what needs it`);
    assert.ok(input.decision.length > 0, `${input.name} says which decision it waits on`);
  }
});

test('RB10 the checked-in document is what the plan renders, not a copy that drifted', async () => {
  // The document is generated. A hand-edited one would describe an order nobody computed, which is the
  // failure this whole file exists to prevent.
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const run = promisify(execFile);
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const { stdout } = await run('./node_modules/.bin/tsx', ['verification/render-deployment-runbook.ts', '--check'], { cwd });
  assert.match(stdout, /matches the plan/, stdout);

  const doc = readFileSync(new URL('../../DEPLOYMENT-RUNBOOK.md', import.meta.url), 'utf8');
  assert.match(doc, /\*\*Generated\*\*/, 'it says it is generated');
  assert.match(doc, /Do not edit by hand/);
  assert.equal(/\p{Script=Han}/u.test(doc), false, 'English, like every other implementation file');
});

test('RB09 the stages come out in the order the stages actually run', () => {
  const order = deploymentOrder();
  const firstOf = (stage) => order.findIndex(step => step.stage === stage);
  // Dailypot is independent, so it is not constrained. The platform stages are.
  assert.ok(firstOf('k1') < firstOf('k2'), 'the calendar and the token before the sale');
  assert.ok(firstOf('k2') < firstOf('k3'), 'seats before anything weighted by seat power');
  assert.ok(firstOf('k3') < firstOf('k5'), 'the NAV before the issuance guard measured against it');
  const potIndex = order.findIndex(step => step.key === 'pot');
  for (const key of ['seats', 'buyback', 'issuance', 'bonds']) {
    assert.ok(order.findIndex(step => step.key === key) > potIndex, `${key} comes after the token`);
  }
});
