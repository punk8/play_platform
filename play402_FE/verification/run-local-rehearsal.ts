import { runRehearsal } from '../tests/rehearsal/runner';

// Explicit local CLI only; no server route, file output, deployment or environment setup.
const report = runRehearsal();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exitCode = report.status === 'passed' ? 0 : 1;
