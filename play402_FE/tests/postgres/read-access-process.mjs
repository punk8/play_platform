import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgReadAccessStore } from '../../src/server/local-read-adapter/pg-store.ts';
import { PersistentLocalReadService } from '../../src/server/local-read-adapter/service.ts';

// Test-only child: no source reader, shared module cache, HTTP listener or bearer output.
let pool, service;
try {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 65536) throw Error('Test input too large.');
  }
  const data = JSON.parse(input);
  pool = createLocalPool(await readLocalConfig());
  const unavailable = () => { throw Error('The original source is not present in this process.'); };
  service = new PersistentLocalReadService(new PgReadAccessStore(pool), {
    round: unavailable, transaction: unavailable, entries: unavailable, leaderboard: unavailable,
  }, data.metadata, data.code, data.settings);
  const reply = await service.handle(data.request, data.cookie);
  process.stdout.write(JSON.stringify({ status: reply.status, body: reply.body }));
} catch { process.stderr.write('Local read access child test failed.'); process.exitCode = 1; }
finally { service?.close(); await pool?.end(); }
