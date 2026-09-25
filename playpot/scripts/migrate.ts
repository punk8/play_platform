import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { migrate, schemaStatus } from '../src/lib/migrate';
import { SUPABASE_ROOT_CA } from '../src/lib/supabase-ca';

// Applies the site's schema to the database DATABASE_URL names and records what it applied.
//
//   tsx scripts/migrate.ts            apply every file that is missing or outdated
//   tsx scripts/migrate.ts --check    report each file as current, outdated or missing; exit 1 unless all are current
//
// The connection is the server's own (the pooler URL on Supabase); the files revoke what the PostgREST roles could
// otherwise reach, so running this never widens access.
const SQL_DIR = fileURLToPath(new URL('../sql', import.meta.url));

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const local = /localhost|127\.0\.0\.1/.test(url);
  const pool = new Pool({ connectionString: url, max: 1, ssl: local ? undefined : { ca: SUPABASE_ROOT_CA, rejectUnauthorized: true } });
  try {
    const states = process.argv.includes('--check') ? await schemaStatus(pool, SQL_DIR) : await migrate(pool, SQL_DIR);
    for (const s of states) process.stdout.write(`${s.state.padEnd(8)} ${s.name}.sql ${s.sha256.slice(0, 12)}${s.applied && s.applied !== s.sha256 ? ` (database has ${s.applied.slice(0, 12)})` : ''}\n`);
    if (states.some(s => s.state !== 'current')) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
