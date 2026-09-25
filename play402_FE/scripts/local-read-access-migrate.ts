import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLocalPool, readLocalConfig } from '../src/server/local-pg/config';
import { migrateReadAccessDatabase } from '../src/server/local-read-adapter/migrate';

export async function runReadAccessMigration(args: readonly string[]): Promise<{ version: 1; applied: boolean }> {
  if (args.length !== 1 || args[0] !== '--apply-local-only') {
    throw new Error('Expected only --apply-local-only.');
  }
  const pool = createLocalPool(await readLocalConfig('owner'), 'owner');
  try {
    return await migrateReadAccessDatabase(pool);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runReadAccessMigration(process.argv.slice(2)).then((migration) => {
    process.stdout.write(JSON.stringify({ mode: 'local-mock', schema: 'play402_read_access_v1', migration }) + '\n');
  }).catch(() => {
    process.stderr.write('Local read access migration failed. No automatic reset or retry was performed.\n');
    process.exitCode = 1;
  });
}
