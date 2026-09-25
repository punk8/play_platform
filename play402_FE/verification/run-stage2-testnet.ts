import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareLocalFixture, renderStage2TestnetReport, runStage2Testnet } from '../tests/platform-rehearsal/stage2-testnet';
import { readTestnetEnv } from '../tests/platform-rehearsal/testnet';

// K2-8: the whole founding sale on the public Robinhood testnet, on the chain's own clock. Resumable: run it
// again with the same out-dir and the phases that finished are skipped.
// Usage: run-stage2-testnet.ts <env-file> <out-dir>
const [envFile, outDir] = process.argv.slice(2);
if (!envFile || !outDir) {
  process.stderr.write('Usage: run-stage2-testnet.ts <env-file> <out-dir>\n');
  process.exitCode = 2;
} else {
  mkdirSync(outDir, { recursive: true });
  const say = (line: string) => process.stderr.write(`${line}\n`);
  // A loopback RPC means a dry run: stand-ins are deployed for everything the public chain already has, so the
  // whole pipeline can be rehearsed before the one-shot genesis-line forward is spent for real.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(readTestnetEnv(envFile).rpcUrl).hostname);
  (loopback ? prepareLocalFixture({ envFile, log: say }) : Promise.resolve(undefined))
    .then(live => runStage2Testnet({ envFile, outDir, live, log: say }))
    .then(state => {
    writeFileSync(join(outDir, 'report.md'), renderStage2TestnetReport(state));
    const passed = state.checks.filter(item => item.ok).length;
    process.stdout.write(`${JSON.stringify({ status: state.status, checks: `${passed}/${state.checks.length}`, transactions: state.txs.length, addresses: state.addresses }, null, 2)}\n`);
    process.exitCode = state.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The stage-2 testnet run stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
