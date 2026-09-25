import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBuybackTestnet } from '../tests/platform-rehearsal/buyback-testnet';

// Stage-3 completion: one buyback period against the live `$POT`, the piece K3-7 did not have.
// Resumable: run it again with the same out-dir and the phases that finished are skipped.
// Usage: run-buyback-testnet.ts <env-file> <out-dir>
const [envFile, outDir] = process.argv.slice(2);
if (!envFile || !outDir) {
  process.stderr.write('Usage: run-buyback-testnet.ts <env-file> <out-dir>\n');
  process.exitCode = 2;
} else {
  mkdirSync(outDir, { recursive: true });
  runBuybackTestnet({ envFile, outDir, log: line => process.stderr.write(`${line}\n`) }).then(state => {
    const passed = state.checks.filter(item => item.ok).length;
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify({ status: state.status, checks: `${passed}/${state.checks.length}`, transactions: state.txs.length, addresses: state.addresses, facts: state.facts }, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ status: state.status, checks: `${passed}/${state.checks.length}`, transactions: state.txs.length, addresses: state.addresses }, null, 2)}\n`);
    process.exitCode = state.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The buyback run stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
