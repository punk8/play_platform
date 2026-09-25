import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runStage2Rehearsal } from '../tests/platform-rehearsal/stage2';

// Drives the founding sale from frozen terms to a withdrawn seat on a local chain, so the sale and House pages
// can be checked against every state they claim to handle. Loopback RPC only; nothing is broadcast anywhere.
// Usage: run-stage2-rehearsal.ts <rpc-url> <out-dir>
const [rpcUrl, outDir] = process.argv.slice(2);
if (!rpcUrl || !outDir) {
  process.stderr.write('Usage: run-stage2-rehearsal.ts <rpc-url> <out-dir>\n');
  process.exitCode = 2;
} else {
  mkdirSync(outDir, { recursive: true });
  runStage2Rehearsal({ rpcUrl, outDir, log: line => process.stderr.write(`${line}\n`) }).then(summary => {
    writeFileSync(join(outDir, 'stage2.json'), `${JSON.stringify(summary, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ status: summary.status, addresses: summary.addresses, eligibility: summary.eligibility }, null, 2)}\n`);
    process.exitCode = summary.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The stage-2 rehearsal stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
