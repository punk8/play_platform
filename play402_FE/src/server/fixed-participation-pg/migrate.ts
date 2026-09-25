import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { fail } from '../fixed-participation-view/errors';
import { migrationDigest, verifyFixedViewSchema } from './schema';

/** Apply only the reviewed new local schema, or verify it without repairing existing objects. */
export async function migrateFixedViewDatabase(ownerPool: Pool): Promise<{ version: 1; applied: boolean }> {
  let client: PoolClient | undefined;
  let began = false, commitStarted = false, discard = false;
  try {
    const sql = await readFile(new URL('./migrations/0001_fixed_views.sql', import.meta.url), 'utf8');
    if (createHash('sha256').update(sql).digest('hex') !== migrationDigest) throw new Error();
    client = await ownerPool.connect();
    const identity = await client.query('select current_database() as db, current_user as role');
    if (identity.rowCount !== 1 || identity.rows.length !== 1 || identity.rows[0].db !== 'play402_local' ||
        identity.rows[0].role !== 'play402_owner') throw new Error();
    began = true;
    await client.query('BEGIN');
    await client.query('select pg_advisory_xact_lock(402, 9)');
    const existing = await client.query("select 1 from pg_namespace where nspname = 'play402_fixed_views_v1'");
    if (existing.rows.length > 1 || existing.rowCount !== existing.rows.length) throw new Error();
    const applied = existing.rows.length === 0;
    if (applied) {
      await client.query(sql);
      const recorded = await client.query('insert into play402_fixed_views_v1.migrations(version, digest) values (1, $1)', [migrationDigest]);
      if (recorded.rowCount !== 1) throw new Error();
    }
    // Inspect catalog metadata before selecting an existing relation that could have been replaced by a view.
    await verifyFixedViewSchema(client);
    if (!applied) {
      const saved = await client.query('select version, digest from play402_fixed_views_v1.migrations');
      if (saved.rowCount !== 1 || saved.rows.length !== 1 || saved.rows[0].version !== 1 || saved.rows[0].digest !== migrationDigest) throw new Error();
    }
    commitStarted = true;
    await client.query('COMMIT');
    return { version: 1, applied };
  } catch {
    if (commitStarted) {
      discard = true;
      return fail('outcome-unknown', 'migration-commit-unconfirmed');
    }
    if (client && began) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
    }
    return fail('storage-failure', 'migration-verification-failed');
  } finally {
    try { client?.release(discard); } catch { /* Never disclose driver cleanup failures. */ }
  }
}
