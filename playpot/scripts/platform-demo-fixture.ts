import { readFileSync, writeFileSync } from 'node:fs';
import { platformConfig } from '../src/lib/platform/config';

// Writes src/lib/platform/demo-ledger.json from a local file ledger (scripts/platform-local-index.ts) and the
// platform variables in .env.local: the simulated ledger the pages fall back to when no chain is configured.
// Usage: platform-demo-fixture.ts [<env-file>]
function loadEnv(file: string): void {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trim().startsWith('#')) continue;
    if (process.env[match[1]] === undefined) process.env[match[1]] = match[2];
  }
}
loadEnv(process.argv[2] ?? '.env.local');
const config = platformConfig();
const file = process.env.PLATFORM_LEDGER_FILE;
if (config === null || !file) throw new Error('The platform variables or PLATFORM_LEDGER_FILE are missing.');
const ledger = JSON.parse(readFileSync(file, 'utf8')) as { chainId: number; cursor: unknown; events: unknown[]; snapshots: unknown[]; leaves: unknown[] };
if (ledger.chainId !== config.chainId) throw new Error('The ledger file belongs to another chain.');
const fixture = {
  label: 'Simulated ledger: a local Anvil rehearsal (K1-8) with illustrative parameters and the public test mnemonic. Not a live chain.',
  generatedOn: '2026-09-20',
  config: { chainId: config.chainId, addresses: config.addresses, epoch: config.epoch, assets: config.assets, policy: config.policy, costs: [] },
  cursor: ledger.cursor, events: ledger.events, snapshots: ledger.snapshots, leaves: ledger.leaves,
};
writeFileSync(new URL('../src/lib/platform/demo-ledger.json', import.meta.url), `${JSON.stringify(fixture)}\n`);
process.stdout.write(`demo-ledger.json: ${ledger.events.length} events, ${ledger.snapshots.length} snapshots, ${ledger.leaves.length} leaves\n`);
