import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime';
import { parseScenarioScope } from '../../src/modules/foundation/context';
async function main() {
  const scope = parseScenarioScope(JSON.parse(process.argv[2]));
  const pool = createLocalPool(await readLocalConfig());
  pool.on('connect', client => {
    const original = client.query;
    client.query = ((...args: unknown[]) => {
      const first = args[0], sql = typeof first === 'string' ? first : (first as { text?: string })?.text;
      if (sql?.trim().toLowerCase() === 'commit') {
        process.send?.({ stage: 'before-commit' });
        return new Promise(() => {});
      }
      return Reflect.apply(original, client, args);
    }) as typeof client.query;
  });
  await new PersistentParticipationReadRuntime(new PgScenarioStore(pool)).sync(scope);
  await pool.end(); throw new Error('Expected controlled interruption.');
}
main().catch(() => { process.send?.({ stage: 'failed' }); process.exitCode = 1; });
