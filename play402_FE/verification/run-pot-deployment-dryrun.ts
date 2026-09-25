import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploymentManifest, renderDryRun, runGenesisDeploymentDryRun } from '../tests/platform-rehearsal/deployment';

// K1-1 dry run CLI: executes the decided genesis deployment plan on a loopback Anvil and writes the plan, the
// frozen manifest and the check report. Usage: run-pot-deployment-dryrun.ts <rpc-url> <out-dir> [<table.json>]
const [rpcUrl, outDir, tableFile = fileURLToPath(new URL('./pot-genesis-table.draft.json', import.meta.url))] = process.argv.slice(2);
if (!rpcUrl || !outDir) {
  process.stderr.write('Usage: run-pot-deployment-dryrun.ts <rpc-url> <out-dir> [<table.json>]\n');
  process.exitCode = 2;
} else {
  const table: unknown = JSON.parse(readFileSync(tableFile, 'utf8'));
  runGenesisDeploymentDryRun({ rpcUrl, table }).then(summary => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'dry-run-report.md'), renderDryRun(summary));
    writeFileSync(join(outDir, 'deployment-plan.local.json'), `${JSON.stringify(summary.plan, null, 2)}\n`);
    writeFileSync(join(outDir, 'k1-1-manifest.json'), `${JSON.stringify(deploymentManifest(table, { epochLength: 30 * 86400, seasonEpochs: 3, challengePeriodSeconds: 48 * 3600, monthlyCapBps: 200 }), null, 2)}\n`);
    process.stdout.write(renderDryRun(summary));
    process.exitCode = summary.status === 'passed' ? 0 : 1;
  }).catch(error => {
    process.stderr.write(`The dry run could not be completed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
