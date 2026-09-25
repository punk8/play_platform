import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { LocalStorageError } from '../local-pg/errors';
import { LocalViewFailure } from '../local-view/service';
import { decodeAccessState, encodeAccessState, type AccessBinding, type AccessState, type AccessStore } from './state';

function storageFailure(): LocalStorageError {
  return new LocalStorageError('STORAGE_FAILURE', 'Local read access storage operation failed.');
}

function parseRevision(input: unknown): number {
  if (typeof input !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(input)) throw storageFailure();
  const revision = Number(input);
  if (!Number.isSafeInteger(revision) || revision < 0) throw storageFailure();
  return revision;
}

/** A local-only request boundary; the caller owns the pool and its lifetime. */
export class PgReadAccessStore implements AccessStore {
  readonly #pool: Pool;

  constructor(pool: Pool) { this.#pool = pool; }

  async transact<T>(binding: AccessBinding, work: (state: AccessState) => T): Promise<T> {
    let client: PoolClient | undefined;
    let commitStarted = false;
    let wrote = false;
    let discard = false;
    try {
      if (typeof binding.key !== 'string' || binding.key.length < 1 || binding.key.length > 2048 ||
          typeof binding.digest !== 'string' || !/^[a-f0-9]{64}$/.test(binding.digest) ||
          !Number.isSafeInteger(binding.limits.maxStateBytes) || binding.limits.maxStateBytes < 1 ||
          binding.limits.maxStateBytes > Math.floor(Number.MAX_SAFE_INTEGER / 2)) throw storageFailure();
      const lock = createHash('sha256').update(`play402-read-access-v1:${binding.key}`).digest().readBigInt64BE().toString();
      client = await this.#pool.connect();
      await client.query('BEGIN');
      const identity = await client.query('select current_database() as db, current_user as role');
      if (identity.rows.length !== 1 || identity.rows[0].db !== 'play402_local' || identity.rows[0].role !== 'play402_app') {
        throw storageFailure();
      }
      // The transaction lock covers absent rows as well as existing realm state.
      await client.query('select pg_advisory_xact_lock($1::bigint)', [lock]);
      // JSONB text adds formatting whitespace; the codec still enforces the exact canonical byte limit.
      const saved = await client.query(
        'select config_digest, revision, case when octet_length(state::text) <= $2 then state else null end as state from play402_read_access_v1.access_states where realm_key = $1 for update',
        [binding.key, binding.limits.maxStateBytes * 2],
      );
      if (saved.rows.length > 1 || saved.rowCount !== saved.rows.length) throw storageFailure();
      const row = saved.rows[0];
      if (row && (row.config_digest !== binding.digest || row.state === null || row.state === undefined)) throw storageFailure();
      const revision = row ? parseRevision(row.revision) : 0;
      const state = decodeAccessState(row ? row.state : null, binding);
      const before = encodeAccessState(state, binding);
      const result = work(state);
      if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
        void Promise.resolve(result).catch(() => {});
        throw new LocalStorageError('STORAGE_FAILURE', 'Local read access callbacks must be synchronous.');
      }
      // Capture immutable JSON before any database await; retained callback state is not a write handle.
      const after = encodeAccessState(state, binding);
      if (after !== before) {
        if (row && revision === Number.MAX_SAFE_INTEGER) {
          throw new LocalStorageError('CAPACITY_EXCEEDED', 'Local read access revision limit reached.');
        }
        const updated = row
          ? await client.query(
            'update play402_read_access_v1.access_states set revision = $1, state = $2::jsonb where realm_key = $3 and config_digest = $4 and revision = $5 returning revision',
            [revision + 1, after, binding.key, binding.digest, revision],
          )
          : await client.query(
            'insert into play402_read_access_v1.access_states(realm_key, config_digest, revision, state) values ($1, $2, 0, $3::jsonb) on conflict do nothing returning revision',
            [binding.key, binding.digest, after],
          );
        if (updated.rowCount !== 1 || updated.rows.length !== 1) throw storageFailure();
        wrote = true;
      }
      commitStarted = true;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (commitStarted) {
        // A failed COMMIT response does not prove rollback. Discard the client and require an explicit re-read.
        discard = true;
        if (wrote) {
          throw new LocalStorageError('WRITE_OUTCOME_UNKNOWN', 'Local read access write outcome is unknown. Re-read the original operation before retrying.');
        }
        throw storageFailure();
      }
      if (client) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
      }
      if (error instanceof LocalViewFailure || error instanceof LocalStorageError) throw error;
      throw storageFailure();
    } finally {
      client?.release(discard);
    }
  }
}
