import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildJobs, checkOperatorFile } from '../src/adapters/platform-operator/config';
import { acquireLock, runLoop, webhookAlert } from '../src/adapters/platform-operator/runner';

// The platform operator: rounds, beacons, $PLAY, epoch rewards and the indexer, one bounded step at a time.
// Usage: run-platform-operator.ts <operator.json> [--once]
// Keys and secrets come from the environment variables the file names; the file holds none of them.
// Runs under systemd, a container or any process supervisor; `--once` suits a scheduler that starts it itself.
async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('Usage: run-platform-operator.ts <operator.json> [--once]\n');
    process.exitCode = 2;
    return;
  }
  const config = checkOperatorFile(JSON.parse(readFileSync(file, 'utf8')));
  const baseDir = path.dirname(path.resolve(file));
  const stateDir = path.isAbsolute(config.stateDir) ? config.stateDir : path.join(baseDir, config.stateDir);
  const release = acquireLock(stateDir);
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop = true; });
  try {
    const jobs = buildJobs(config, baseDir);
    const webhook = config.alerts.webhookEnv ? process.env[config.alerts.webhookEnv] : undefined;
    process.stderr.write(`operator started: ${jobs.map(job => job.name).join(', ')}\n`);
    await runLoop(jobs, {
      stateDir, intervalSeconds: config.intervalSeconds, maxStepsPerCycle: 10, alertAfter: config.alertAfter,
      log: line => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
      ...(webhook ? { alert: webhookAlert(webhook) } : {}),
      once: process.argv.includes('--once'),
      stopped: () => stop,
    });
  } finally {
    release();
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
