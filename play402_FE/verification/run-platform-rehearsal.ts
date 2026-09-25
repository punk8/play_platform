import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderRehearsalReport, runPlatformRehearsal } from '../tests/platform-rehearsal/runner';

// Local rehearsal CLI: needs a running Anvil on a loopback RPC and a `forge build` in x402/. Writes the report,
// the canonical snapshots, the engine outputs and the ledger into <out>; never touches a public network.
// Usage: run-platform-rehearsal.ts <rpc-url> <out-dir>
const [rpcUrl, outDir] = process.argv.slice(2);
if (!rpcUrl || !outDir) {
  process.stderr.write('Usage: run-platform-rehearsal.ts <rpc-url> <out-dir>\n');
  process.exitCode = 2;
} else {
  runPlatformRehearsal({ rpcUrl, log: line => process.stderr.write(`${line}\n`) }).then(summary => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'rehearsal-report.md'), renderRehearsalReport(summary));
    for (const epoch of summary.epochs) {
      writeFileSync(join(outDir, `epoch-${epoch.epochId}.snapshot.json`), `${JSON.stringify(epoch.snapshot, null, 2)}\n`);
      writeFileSync(join(outDir, `epoch-${epoch.epochId}.engine.json`), `${JSON.stringify(epoch.engine, null, 2)}\n`);
    }
    const { ledger, ...rest } = summary;
    writeFileSync(join(outDir, 'ledger.json'), `${JSON.stringify({ ...ledger, raw: undefined }, null, 2)}\n`);
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify({ ...rest, epochs: rest.epochs.map(epoch => ({ ...epoch, snapshot: undefined, engine: undefined })) }, null, 2)}\n`);
    process.stdout.write(renderRehearsalReport(summary));
    process.exitCode = summary.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The rehearsal could not be completed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
