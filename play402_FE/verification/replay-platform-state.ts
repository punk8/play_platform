import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { abisFor } from '../tests/platform-rehearsal/replay-fixture';
import { renderReplayReport, replayPlatformState, type ReplayAddresses } from '../tests/platform-rehearsal/replay';

// K3-6 recovery: rebuild every positionId, allocationId, distribution root and budgetId from the chain's own
// events and report every disagreement with what the contracts say now. Read-only: it holds no key and sends
// nothing. Usage: replay-platform-state.ts <config.json> <out-dir>
//
// The config names the RPC, the chain and the addresses:
//   { "rpcUrl": "...", "chainId": 46630, "fromBlock": 1, "toBlock": 2, "maxBlocks": 10000,
//     "addresses": { "seats": "0x…", "sale": "0x…", "distributions": "0x…", "distributor": "0x…", "growth": "0x…" } }
type Config = Readonly<{
  rpcUrl: string; chainId: number; fromBlock: number; toBlock?: number; maxBlocks?: number; addresses: ReplayAddresses;
}>;

const [configPath, outDir] = process.argv.slice(2);
if (!configPath || !outDir) {
  process.stderr.write('Usage: replay-platform-state.ts <config.json> <out-dir>\n');
  process.exitCode = 2;
} else {
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
  mkdirSync(outDir, { recursive: true });
  replayPlatformState({ ...config, abis: abisFor(), log: line => process.stderr.write(`${line}\n`) })
    .then(report => {
      writeFileSync(join(outDir, 'replay.json'), `${JSON.stringify(report, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2)}\n`);
      writeFileSync(join(outDir, 'replay.md'), renderReplayReport(report));
      process.stdout.write(`${JSON.stringify({ status: report.status, counts: report.counts, disagreements: report.disagreements.length }, null, 2)}\n`);
      // A disagreement is not a crash, but it must not read as success either.
      process.exitCode = report.status === 'agrees' ? 0 : 1;
    })
    .catch(error => {
      process.stderr.write(`The replay stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
      process.exitCode = 2;
    });
}
