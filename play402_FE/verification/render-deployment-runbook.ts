import { readFileSync, writeFileSync } from 'node:fs';
import {
  DEFERRED, DEPLOYER_ACTS, GOVERNANCE_WIRING, GRANTS, LIBRARIES, ONE_WAY, PENDING, PREREQUISITES, REFERENCE_PLAN, STEPS, deploymentOrder,
} from '../tests/platform-rehearsal/runbook';

// Renders DEPLOYMENT-RUNBOOK.md from the executable plan the tests check, so the document cannot drift from what
// the deployment tool does. Usage: render-deployment-runbook.ts [--check]
const STAGE_TITLE: Record<string, string> = {
  governance: 'Governance',
  dailypot: 'Dailypot',
  k1: 'Stage 1 - revenue, treasury and the calendar',
  k2: 'Stage 2 - the founding sale, Seats and principal',
  k3: 'Stage 3 - partner distributions, growth, NAV and buybacks',
  k4: 'Stage 4 - restricted external strategy',
  k5: 'Stage 5 - issuance and bonds',
};

function render(): string {
  const order = deploymentOrder();
  const children = STEPS.reduce((n, step) => n + (step.creates?.length ?? 0), 0);
  const lines: string[] = [
    '# Deployment runbook',
    '',
    '**Generated** from the executable plan (`play402_FE/tests/platform-rehearsal/deploy/plan.ts`, read through',
    '`play402_FE/tests/platform-rehearsal/runbook.ts`) by `play402_FE/verification/render-deployment-runbook.ts`.',
    'Do not edit by hand: the order, the dependencies, the created contracts and the role table are derived from the',
    'same plan the deployment tool executes, so a contract that gains an argument changes this file rather than',
    'silently invalidating it. `npm run --prefix play402_FE check:runbook` fails if the two disagree.',
    '',
    `The whole system is ${STEPS.length} deployments and ${children} contracts created inside their constructors, wired by one`,
    'Timelock batch. Every contract is constructed with the Timelock as its administrator; the deployer never holds',
    'a role, so there is nothing for it to renounce, and the verification step proves that from the chain’s events.',
    '',
    '## 0. Before anything',
    '',
    '| What | Why |',
    '| --- | --- |',
  ];
  for (const step of PREREQUISITES) lines.push(`| \`${step.key}\` (${step.contract}) | ${step.why} |`);

  lines.push('', '## 1. The order', '', `${order.length} deployments, in this order. The nonce order is the plan’s order, so every address is known before the first transaction.`, '');
  let lastStage = '';
  let n = 0;
  for (const step of order) {
    if (step.stage !== lastStage) {
      lines.push('', `### ${STAGE_TITLE[step.stage]}`, '', '| # | Contract | Needs | Why |', '| --- | --- | --- | --- |');
      lastStage = step.stage;
    }
    n += 1;
    const needs = step.needs.length === 0 ? '-' : step.needs.map(key => `\`${key}\``).join(', ');
    const creates = step.creates ? ` **Creates \`${step.creates.join('`, `')}\` in its constructor; never deployed separately.**` : '';
    const names = step.names ? ` **Names \`${step.names.join('`, `')}\` before it exists: the address is predicted from the nonce.**` : '';
    lines.push(`| ${n} | \`${step.key}\` — ${step.contract} | ${needs} | ${step.why}.${creates}${names} |`);
  }

  lines.push('', '## 2. What the deployer does after deploying', '',
    'Nothing that leaves it holding anything. Two one-time settings that only the deploying account may make, and',
    'two permissionless distributions of tables frozen at construction.', '',
    '| Call | Why |', '| --- | --- |');
  for (const act of DEPLOYER_ACTS) lines.push(`| \`${act.call}\` | ${act.why} |`);

  lines.push('', '## 3. The governance batch', '',
    'One `scheduleBatch` on the Timelock, proposed by the Safe; after the delay anyone executes it. The deployment tool',
    'writes it as a Safe Transaction Builder file with every call decoded for review.', '',
    '### 3.1 Roles, after the batch', '',
    'Constructor grants and batch grants together are the complete table: the verification rebuilds each holder set',
    'from RoleGranted and RoleRevoked events and requires it to equal this one exactly.', '',
    '| Role | On | To | Why |', '| --- | --- | --- | --- |');
  for (const g of GRANTS) lines.push(`| \`${g.role}\` | \`${g.on}\` | ${g.to} | ${g.why} |`);
  lines.push('', '### 3.2 Configuration in the same batch', '', '| Call | Why |', '| --- | --- |');
  for (const w of GOVERNANCE_WIRING) lines.push(`| \`${w.call}\` | ${w.why} |`);

  lines.push('', '## 4. Acts that cannot be undone', '',
    'Each is the reason a rehearsal exists. Read the third column before the first.', '',
    '| Act | On | Why | If it is wrong |', '| --- | --- | --- | --- |');
  for (const a of ONE_WAY) lines.push(`| \`${a.act}\` | ${a.on} | ${a.why} | ${a.ifWrong} |`);

  lines.push('', '## 5. Not deployed, and why', '', '| What | Why |', '| --- | --- |');
  for (const d of DEFERRED) lines.push(`| ${d.contract} | Deferred: ${d.why} |`);
  for (const l of LIBRARIES) lines.push(`| ${l.contract} | Library: ${l.why} |`);
  lines.push('| `src/Play402.sol` | Out of scope: an earlier standalone token nothing imports (AUDIT-PACKAGE.md §1) |');

  lines.push('', '## 6. What is still pending', '',
    'Every input the parameter file needs, grouped by the decision it waits for. None has a default: the check',
    'refuses a stage whose inputs are null and names each one.', '',
    '| Inputs | Needed by | Decision |', '| --- | --- | --- |');
  for (const p of PENDING) lines.push(`| ${p.name} | ${p.neededBy.join(', ')} | ${p.decision} |`);

  lines.push('', '## 7. How it is executed', '',
    '`play402_FE/verification/run-platform-deploy.ts <params.json> <out-dir> <command>`, with the deployer key in',
    'the environment and never on disk:', '',
    '| Command | What it does |', '| --- | --- |',
    '| `check` | the parameter file against its schema; lists every undecided input and the stages it blocks |',
    '| `plan` | the plan: every address predicted, every call encoded; writes `plan.json` |',
    '| `deploy` | preflight (chain, Safe, Timelock, U and its decimals, the venue), then every deployment and deployer call; resumable from `state.json` |',
    '| `propose` | writes the Safe Transaction Builder file for the governance batch (on a test network it can sign with the test owners instead) |',
    '| `execute` | executes the batch once the delay has passed |',
    '| `verify` | code, children, getters and the exact role table from events; writes `verification.json` and `manifest.json` |',
    '',
    `Rehearsed end to end on a local chain by \`platform-deploy.test.mjs\` (PD04): all ${STEPS.length} deployments, the deployer calls, the batch`,
    `of ${REFERENCE_PLAN.governanceCalls.length} calls through a real Timelock, and the verification with no failed check.`, '');
  return `${lines.join('\n')}\n`;
}

const target = new URL('../../DEPLOYMENT-RUNBOOK.md', import.meta.url);
const rendered = render();
if (process.argv.includes('--check')) {
  let current = '';
  try { current = readFileSync(target, 'utf8'); } catch { current = ''; }
  if (current !== rendered) {
    process.stderr.write('DEPLOYMENT-RUNBOOK.md is out of date. Re-render it from the plan.\n');
    process.exitCode = 1;
  } else {
    process.stdout.write('DEPLOYMENT-RUNBOOK.md matches the plan.\n');
  }
} else {
  writeFileSync(target, rendered);
  process.stdout.write(`wrote ${rendered.split('\n').length} lines\n`);
}
