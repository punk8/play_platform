import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deployTestnetGovernance } from '../tests/platform-rehearsal/governance';

// Deploys the governance stand-ins of a test network (D-K8 rehearsal): a Safe 3/5 through the canonical factory
// and a self-administered Timelock the Safe proposes to. Keys come from the ignored env file.
// Usage: run-testnet-governance.ts <env-file> <out-dir> [minDelaySeconds]
const [envFile, outDir, delay] = process.argv.slice(2);
if (!envFile || !outDir) {
  process.stderr.write('Usage: run-testnet-governance.ts <env-file> <out-dir> [minDelaySeconds]\n');
  process.exitCode = 2;
} else {
  const parameters = delay ? { minDelaySeconds: Number(delay) } : undefined;
  deployTestnetGovernance({ envFile, parameters, log: line => process.stderr.write(`${line}\n`) }).then(result => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'governance.json'), `${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ safe: result.safe, timelock: result.timelock, guardian: result.guardian, signers: result.signers, threshold: result.threshold, minDelaySeconds: result.minDelaySeconds }, null, 2)}\n`);
    process.exitCode = result.checks.every(check => check.ok) ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The governance deployment stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
