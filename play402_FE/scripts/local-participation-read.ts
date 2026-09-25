import { parseScenarioScope } from '../src/modules/foundation/context';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';

async function readInput() {
  if (process.stdin.isTTY) throw new Error('Explicit JSON input required.');
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > 65536) throw new Error('Input too large.'); chunks.push(Buffer.from(chunk)); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function main() {
  const [command, scenarioId] = process.argv.slice(2);
  if (process.argv.length !== 4 || !['sync', 'inspect', 'round', 'transaction'].includes(command)) throw new Error('Invalid command.');
  const scope = parseScenarioScope({ mode: 'local-mock', schemaVersion: 1, environmentId: 'local-participation', scenarioId, scenarioRevision: 0 });
  const input = command === 'transaction' ? await readInput() : undefined;
  const pool = createLocalPool(await readLocalConfig());
  try {
    const runtime = new PersistentParticipationReadRuntime(new PgScenarioStore(pool));
    const result = command === 'sync' ? await runtime.sync(scope) : command === 'inspect' ? await runtime.inspect(scope) :
      command === 'round' ? await runtime.round(scope) : await runtime.transaction(scope, input);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally { await pool.end(); }
}
main().catch(() => {
  process.stderr.write('Local participation query failed. No purchase, reset or automatic retry was performed.\n');
  process.exitCode = 1;
});
