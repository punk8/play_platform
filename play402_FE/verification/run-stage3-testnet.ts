import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runStage3Testnet } from '../tests/platform-rehearsal/stage3-testnet';

// K3-7: one funding, one confirmation, one claim and one project disbursement on the ledger stage 2 left
// behind. Resumable: run it again with the same out-dir and the phases that finished are skipped.
// Usage: run-stage3-testnet.ts <env-file> <out-dir>
const [envFile, outDir] = process.argv.slice(2);
if (!envFile || !outDir) {
  process.stderr.write('Usage: run-stage3-testnet.ts <env-file> <out-dir>\n');
  process.exitCode = 2;
} else {
  mkdirSync(outDir, { recursive: true });
  runStage3Testnet({ envFile, outDir, log: line => process.stderr.write(`${line}\n`) }).then(state => {
    const passed = state.checks.filter(item => item.ok).length;
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify({ status: state.status, checks: `${passed}/${state.checks.length}`, transactions: state.txs.length, addresses: state.addresses, facts: state.facts }, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ status: state.status, checks: `${passed}/${state.checks.length}`, transactions: state.txs.length, addresses: state.addresses }, null, 2)}\n`);
    process.exitCode = state.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The stage-3 acceptance stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
