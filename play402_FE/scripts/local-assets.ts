import { parseScenarioScope } from '../src/modules/foundation/context';
import { identifier } from '../src/modules/foundation/validation';
import { balanceFromView } from '../src/adapters/mock/asset-genesis';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentAssetRuntime } from '../src/server/local-pg/asset-runtime';

async function readInitialization(): Promise<unknown> {
  if (process.stdin.isTTY) throw new Error('Initialization requires explicit JSON input.');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error('Initialization input is too large.');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function main() {
  const [command, scenarioId, accountId, assetId] = process.argv.slice(2);
  if (!['initialize', 'inspect', 'balance'].includes(command) ||
      process.argv.length !== (command === 'balance' ? 6 : 4)) throw new Error('Invalid local asset command.');
  const scope = parseScenarioScope({ mode: 'local-mock', schemaVersion: 1,
    environmentId: 'local-assets', scenarioId, scenarioRevision: 0 });
  if (command === 'balance') { identifier(accountId, 'accountId'); identifier(assetId, 'assetId'); }
  const initial = command === 'initialize' ? await readInitialization() : undefined;
  const pool = createLocalPool(await readLocalConfig());
  const runtime = new PersistentAssetRuntime(new PgScenarioStore(pool));
  try {
    if (command === 'initialize') {
      process.stdout.write(JSON.stringify(await runtime.initialize(scope, initial)) + '\n');
    } else {
      const state = await runtime.inspect(scope);
      if (command === 'balance') {
        const account = state.accounts.find(a => a.accountId === accountId);
        const asset = state.assets.find(a => a.assetId === assetId);
        if (!account || !asset) throw new Error('Unknown registered identity.');
        process.stdout.write(JSON.stringify({ mode: state.mode, executionKind: state.executionKind,
          initialization: state.initialization, balance: balanceFromView(state, { account, asset }) }) + '\n');
      } else process.stdout.write(JSON.stringify(state) + '\n');
    }
  } finally { await pool.end(); }
}

main().catch(() => {
  process.stderr.write('Local asset command failed. Check explicit fixture input and the original scenario; no automatic funding or reset was performed.\n');
  process.exitCode = 1;
});
