import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { platformConfig } from '../src/lib/platform/config';
import { createFileStore } from '../src/lib/platform/file-store';
import { indexStep } from '../src/lib/platform/indexer';
import { createRpcSource } from '../src/lib/platform/rpc-source';

// Local indexer for development: reads the platform variables from .env.local, indexes a loopback chain into
// the JSON-file store named by PLATFORM_LEDGER_FILE and stops when the safe head is reached. It refuses any
// RPC that is not on the loopback interface unless PLATFORM_INDEX_PUBLIC=yes says a public test network is
// meant (read-only; nothing is ever sent); production indexing is the POST /api/platform/index job.
// Usage: platform-local-index.ts [<env-file>] [<engine-output-dir>]
// The optional directory holds the engine's epoch-*.engine.json files (a rehearsal output); their leaves and
// proofs are stored first, the way the publishing job stores them in production.
function loadEnv(file: string): void {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trim().startsWith('#')) continue;
    const value = match[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

async function main(): Promise<number> {
  loadEnv(process.argv[2] ?? '.env.local');
  const file = process.env.PLATFORM_LEDGER_FILE;
  if (!file) {
    process.stderr.write('PLATFORM_LEDGER_FILE is not set.\n');
    return 2;
  }
  const config = platformConfig();
  if (config === null) {
    process.stderr.write('The platform variables are incomplete (chain id, the nine addresses, epoch T0).\n');
    return 2;
  }
  const host = new URL(config.rpcUrl || 'http://invalid').hostname;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) && process.env.PLATFORM_INDEX_PUBLIC !== 'yes') {
    process.stderr.write('The local indexer only runs against a loopback RPC (set PLATFORM_INDEX_PUBLIC=yes for a public test network).\n');
    return 2;
  }
  const store = createFileStore(file, config.chainId);
  const engineDir = process.argv[3];
  if (engineDir) {
    type EngineLeaf = { allocationId: number; beneficiary: string; houseId: number; asset: string; rawAmountAtoms: string; trancheId: number; proof: string[] };
    type EngineRoot = { rootId: number; protocolId: number; bucketIndex: number; leaves: EngineLeaf[] };
    let leaves = 0;
    for (const name of readdirSync(engineDir).filter(entry => /^epoch-\d+\.engine\.json$/.test(entry)).sort()) {
      const engine = JSON.parse(readFileSync(join(engineDir, name), 'utf8')) as { roots: EngineRoot[] };
      const rows = engine.roots.flatMap(root => root.leaves.map(leaf => ({
        rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, houseId: leaf.houseId, asset: leaf.asset, rawAmountAtoms: leaf.rawAmountAtoms,
        trancheId: leaf.trancheId, proof: leaf.proof, protocolId: root.protocolId, bucket: root.bucketIndex,
      })));
      await store.putLeaves(rows);
      leaves += rows.length;
    }
    process.stdout.write(`${JSON.stringify({ leavesStored: leaves })}\n`);
  }
  const source = createRpcSource(config);
  for (let step = 1; step <= 200; step++) {
    const outcome = await indexStep({ source, store, config });
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    if (!outcome.ok) return 1;
    if (outcome.status === 'idle') return 0;
  }
  process.stderr.write('Stopped after 200 steps; run again to continue.\n');
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  process.stderr.write(`The local indexer failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 1;
});
