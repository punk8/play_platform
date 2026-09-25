import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { LocalStorageError } from '../local-pg/errors';

export async function migrateReadAccessDatabase(owner: Pool): Promise<{ version: 1; applied: boolean }> {
  let client: PoolClient | undefined;
  let commitStarted = false;
  let discard = false;
  try {
    const source = await readFile(new URL('./migrations/0001_read_access.sql', import.meta.url), 'utf8');
    const digest = createHash('sha256').update(source).digest('hex');
    client = await owner.connect();
    await client.query('BEGIN');
    const identity = await client.query('select current_database() as db, current_user as role');
    if (identity.rows.length !== 1 || identity.rows[0].db !== 'play402_local' || identity.rows[0].role !== 'play402_owner') {
      throw new Error('Wrong migration target.');
    }
    await client.query('select pg_advisory_xact_lock(402, 8)');
    const existing = await client.query("select 1 from pg_namespace where nspname = 'play402_read_access_v1'");
    if (existing.rowCount) {
      const saved = await client.query('select version, digest from play402_read_access_v1.migrations');
      if (saved.rowCount !== 1 || saved.rows.length !== 1 || saved.rows[0].version !== 1 || saved.rows[0].digest !== digest) {
        throw new Error('Migration differs.');
      }
      commitStarted = true;
      await client.query('COMMIT');
      return { version: 1, applied: false };
    }
    // Execute only the checked-in static SQL; never accept SQL or identifiers from callers.
    await client.query(source);
    await client.query('insert into play402_read_access_v1.migrations(version, digest) values (1, $1)', [digest]);
    commitStarted = true;
    await client.query('COMMIT');
    return { version: 1, applied: true };
  } catch {
    if (commitStarted) {
      // A missing COMMIT response is not evidence of rollback; never reuse this owner connection.
      discard = true;
      throw new LocalStorageError('MIGRATION_MISMATCH', 'Local read access migration outcome is unknown. Verify the original migration before retrying.');
    }
    if (client) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
    }
    throw new LocalStorageError('MIGRATION_MISMATCH', 'Local read access migration could not be verified or applied.');
  } finally {
    client?.release(discard);
  }
}
