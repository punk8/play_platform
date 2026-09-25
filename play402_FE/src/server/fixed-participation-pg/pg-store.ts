import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createFixedViewBinding, digest, matchingBinding, safeId, type FixedViewBinding } from '../fixed-participation-view/config';
import { fail, failureInfo, failureResponse, response, safeStorageError } from '../fixed-participation-view/errors';
import { credentialDigest, type FixedViewOperation, type FixedViewStore } from '../fixed-participation-view/memory';
import { copyMemoryValue, nextSequence, validateState, type FixedViewState } from '../fixed-participation-view/state';

const operations = ['reserve', 'refresh', 'publish-check', 'publish', 'read-check', 'read-final',
  'observe', 'release', 'revoke', 'issue-test-grant'];
const allocationLock = createHash('sha256').update('play402-fixed-views-v1:realm-allocation').digest().readBigInt64BE().toString();
const storageFailure = (): never => fail('storage-failure', 'fixed-view-storage-failed');

function revision(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value)) return storageFailure();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return storageFailure();
  return parsed;
}

function slot(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 128) return storageFailure();
  return value;
}

function rejectAsync(value: unknown) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    try {
      Promise.prototype.then.call(value, undefined, () => undefined);
      return fail('invalid', 'asynchronous-transaction');
    } catch (error) { if (failureInfo(error)) throw error; }
  }
}

/** Local-only persistence of the existing fixed-view contract; callers own pool lifetime. */
export class PgFixedViewStore implements FixedViewStore {
  readonly #binding: FixedViewBinding;

  constructor(private readonly pool: Pool, config: unknown) {
    this.#binding = createFixedViewBinding(config);
  }

  async transact<T>(binding: FixedViewBinding, operation: FixedViewOperation, work: (state: FixedViewState) => T): Promise<T> {
    let client: PoolClient | undefined;
    let began = false, commitStarted = false, wrote = false, discard = false;
    try {
      matchingBinding(binding, this.#binding);
      if (!operations.includes(operation) || typeof work !== 'function') return fail('invalid', 'invalid-transaction');
      const bound = this.#binding, { config } = bound;
      const realmLock = createHash('sha256').update('play402-fixed-views-v1:realm:' + config.realmId).digest().readBigInt64BE().toString();
      client = await this.pool.connect();
      const identity = await client.query('select current_database() as db, current_user as role');
      if (identity.rowCount !== 1 || identity.rows.length !== 1 || identity.rows[0].db !== 'play402_local' ||
          identity.rows[0].role !== 'play402_app') return storageFailure();
      began = true;
      await client.query('BEGIN');
      // This stable realm lock also protects absence. Configuration changes do not create another identity.
      await client.query('select pg_advisory_xact_lock($1::bigint)', [realmLock]);
      const saved = await client.query(
        'select realm_slot, config_digest, revision::text as revision, state_digest, case when octet_length(state_text) <= $2 then state_text else null end as state_text from play402_fixed_views_v1.view_states where realm_id = $1 for update',
        [config.realmId, config.maxStateBytes],
      );
      if (saved.rows.length > 1 || saved.rowCount !== saved.rows.length) return storageFailure();
      const row = saved.rows[0];
      let previousRevision = 0, state: FixedViewState;
      if (row) {
        slot(row.realm_slot);
        if (row.config_digest !== bound.digest) return fail('binding-mismatch', 'stored-configuration-binding');
        previousRevision = revision(row.revision);
        const text: unknown = row.state_text;
        if (typeof text !== 'string' || !text.length || text.length > config.maxStateBytes ||
            Buffer.byteLength(text, 'utf8') > config.maxStateBytes || typeof row.state_digest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(row.state_digest) || digest(text) !== row.state_digest) return storageFailure();
        state = validateState(JSON.parse(text), bound);
        if (JSON.stringify(state) !== text) return storageFailure();
      } else {
        state = validateState({ schemaVersion: 1, realmId: config.realmId, bindingDigest: bound.digest,
          sequence: 0, grants: [] }, bound);
      }
      const before = JSON.stringify(state), staged = copyMemoryValue(state, config.maxStateBytes, false);
      const returned = work(staged);
      rejectAsync(returned);
      // Detach output and serialize the entire validated state before the next database await.
      const result = copyMemoryValue(returned, config.maxStateBytes);
      const candidate = validateState(staged, bound, state.sequence), after = JSON.stringify(candidate);
      if (after !== before) {
        if (row && previousRevision === Number.MAX_SAFE_INTEGER) return fail('capacity', 'revision-capacity');
        let allocatedSlot: number | undefined;
        if (!row) {
          if (operation !== 'issue-test-grant' || !candidate.grants.length) return fail('unauthorized', 'realm-allocation-required');
          await client.query('select pg_advisory_xact_lock($1::bigint)', [allocationLock]);
          const occupied = await client.query('select realm_slot from play402_fixed_views_v1.view_states order by realm_slot limit 129');
          if (occupied.rowCount !== occupied.rows.length || occupied.rows.length > 128) return storageFailure();
          const used = new Set<number>();
          for (const row of occupied.rows) {
            const value = slot(row.realm_slot);
            if (used.has(value)) return storageFailure();
            used.add(value);
          }
          for (let index = 1; index <= 128; index++) if (!used.has(index)) { allocatedSlot = index; break; }
          if (allocatedSlot === undefined) return fail('capacity', 'realm-capacity');
        }
        const updated = row ? await client.query(
          'update play402_fixed_views_v1.view_states set revision = $1, state_digest = $2, state_text = $3 where realm_id = $4 and config_digest = $5 and revision = $6 returning revision::text as revision',
          [previousRevision + 1, digest(after), after, config.realmId, bound.digest, previousRevision],
        ) : await client.query(
          'insert into play402_fixed_views_v1.view_states(realm_slot, realm_id, config_digest, revision, state_digest, state_text) values ($1, $2, $3, $4, $5, $6) returning revision::text as revision',
          [allocatedSlot, config.realmId, bound.digest, 1, digest(after), after],
        );
        if (updated.rowCount !== 1 || updated.rows.length !== 1 || revision(updated.rows[0].revision) !== previousRevision + 1) {
          return storageFailure();
        }
        wrote = true;
      }
      commitStarted = true;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (commitStarted) {
        discard = true;
        return fail(wrote ? 'outcome-unknown' : 'storage-failure', wrote ? 'commit-unconfirmed' : 'read-unconfirmed');
      }
      if (client && began) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
      }
      return safeStorageError(error);
    } finally {
      try { client?.release(discard); } catch { /* Pool cleanup must not disclose driver errors. */ }
    }
  }

  async issueTestGrant(accountInput: unknown) {
    try {
      const accountId = safeId(accountInput), binding = this.#binding;
      if (!binding.config.queries.some(profile => profile.query.viewer.accountId === accountId)) return fail('unauthorized', 'account-unavailable');
      const credential = randomBytes(32).toString('hex'), fingerprint = credentialDigest(credential, binding);
      const grantId = await this.transact(binding, 'issue-test-grant', state => {
        if (state.grants.length >= binding.config.maxGrants) return fail('capacity', 'grant-capacity');
        if (state.grants.some(grant => grant.credentialDigest === fingerprint)) return fail('conflict', 'credential-conflict');
        const grantId = String(nextSequence(state));
        state.grants.push({ credentialDigest: fingerprint, grantId, accountId, views: [] });
        return grantId;
      });
      return response({ status: 'granted' as const, credential, grantId, accountId });
    } catch (error) {
      // In particular, an unconfirmed grant commit must not expose a credential as usable.
      return failureResponse(error);
    }
  }
}
