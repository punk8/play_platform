import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { LocalStorageError } from './errors';

export async function migrateLocalDatabase(owner: Pool): Promise<{ version: 1; applied: boolean }> {
  const source = await readFile(new URL('./migrations/0001_local_snapshots.sql', import.meta.url), 'utf8');
  const digest = createHash('sha256').update(source).digest('hex');
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    const identity = await client.query('select current_database() as db, current_user as role');
    if (identity.rows[0].db !== 'play402_local' || identity.rows[0].role !== 'play402_owner') throw new Error('Wrong migration target.');
    await client.query('select pg_advisory_xact_lock(402, 7)');
    const existing = await client.query("select 1 from pg_namespace where nspname = 'play402_local_v1'");
    if (existing.rowCount) {
      const saved = await client.query('select version, digest from play402_local_v1.migrations');
      if (saved.rowCount !== 1 || saved.rows[0].version !== 1 || saved.rows[0].digest !== digest) throw new Error('Migration differs.');
      await client.query('COMMIT');
      return { version: 1, applied: false };
    }
    // Only the checked-in static migration is executed as SQL; no user-provided SQL or destructive push.
    await client.query(source);
    await client.query('insert into play402_local_v1.migrations(version, digest) values (1, $1)', [digest]);
    await client.query('COMMIT');
    return { version: 1, applied: true };
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    throw new LocalStorageError('MIGRATION_MISMATCH', 'Local migration could not be verified or applied.');
  } finally { client.release(); }
}
