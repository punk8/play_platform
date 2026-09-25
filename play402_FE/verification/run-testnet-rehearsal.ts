import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawTestnetRound, renderTestnetReport, runTestnetRehearsal, type TestnetParameters, type TestnetState } from '../tests/platform-rehearsal/testnet';

// Testnet rehearsal CLI (card 17 + K1-8 testnet part). Keys come from an ignored env file; every step is persisted
// in <out-dir>/state.json so the command can be re-run after a crash and resumes where it stopped.
// Usage: run-testnet-rehearsal.ts <env-file> <out-dir> [deploy|epochs|index|all] [key=value ...]
//        run-testnet-rehearsal.ts <env-file> <out-dir> draw <roundId>
//        run-testnet-rehearsal.ts <env-file> <out-dir> report
const [envFile, outDir, command = 'all', ...rest] = process.argv.slice(2);
const usage = 'Usage: run-testnet-rehearsal.ts <env-file> <out-dir> [deploy|epochs|index|all|draw <roundId>|report] [key=value ...]\n';
const say = (line: string) => process.stderr.write(`${line}\n`);

function overrides(pairs: readonly string[]): Partial<TestnetParameters> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error(`not a key=value override: ${pair}`);
    const key = pair.slice(0, at);
    const value = pair.slice(at + 1);
    out[key] = /^-?\d+$/.test(value) ? Number(value) : value.startsWith('[') || value.startsWith('{') ? JSON.parse(value) : value;
  }
  return out as Partial<TestnetParameters>;
}

function writeReport(state: TestnetState): void {
  writeFileSync(join(outDir, 'rehearsal-report.md'), renderTestnetReport(state));
}

if (!envFile || !outDir) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else if (command === 'report') {
  const state = JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')) as TestnetState;
  writeReport(state);
  process.stdout.write(renderTestnetReport(state));
} else if (command === 'draw') {
  const roundId = Number(rest[0]);
  if (!Number.isSafeInteger(roundId) || roundId < 1) {
    process.stderr.write(usage);
    process.exitCode = 2;
  } else {
    drawTestnetRound({ envFile, outDir, roundId, log: say }).then(draw => {
      process.stdout.write(`${JSON.stringify(draw, null, 2)}\n`);
      writeReport(JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')) as TestnetState);
    }).catch(error => {
      process.stderr.write(`The draw could not be completed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
      process.exitCode = 1;
    });
  }
} else if (!['deploy', 'epochs', 'index', 'all'].includes(command)) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else {
  runTestnetRehearsal({ envFile, outDir, phase: command as 'deploy' | 'epochs' | 'index' | 'all', parameters: overrides(rest), log: say }).then(state => {
    writeReport(state);
    process.stdout.write(renderTestnetReport(state));
    process.exitCode = state.status === 'failed' ? 1 : 0;
  }).catch(error => {
    process.stderr.write(`The rehearsal stopped: ${error instanceof Error ? error.message : 'unknown error'}\nRe-run the same command to resume from state.json.\n`);
    try {
      writeReport(JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')) as TestnetState);
    } catch {
      // no state yet
    }
    process.exitCode = 1;
  });
}
