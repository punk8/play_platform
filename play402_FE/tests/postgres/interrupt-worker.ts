import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store';
import { parseScenarioScope } from '../../src/modules/foundation/context';

async function main() {
  const scope = parseScenarioScope(JSON.parse(process.argv[2]));
  const pool = createLocalPool(await readLocalConfig());
  pool.on('connect', (client) => {
    const original = client.query;
    client.query = ((...args: unknown[]) => {
      const first = args[0];
      const text = typeof first === 'string' ? first : (first as { text?: string })?.text;
      if (text?.trim().toLowerCase() === 'commit') {
        process.send?.({ stage: 'before-commit' });
        // Test parent kills this process after real SQL writes, before COMMIT reaches PostgreSQL.
        return new Promise(() => {});
      }
      return Reflect.apply(original, client, args);
    }) as typeof client.query;
  });
  await new PgScenarioStore(pool).mutate(scope, (session) => {
    session.compareAndSwap({ scope, namespace: 'interrupt-test', recordId: 'one' }, null, { committed: false });
  });
  await pool.end();
  throw new Error('Worker should have been interrupted.');
}
main().catch(() => { process.send?.({ stage: 'failed' }); process.exitCode = 1; });
