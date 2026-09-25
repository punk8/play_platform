import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { FoundationError } from '../../modules/foundation/validation';
import { MockJournalError, assertScope } from '../../adapters/mock/values';
import { MockStateError, parseSnapshot, snapshotKeyId, type StoredSnapshot } from '../../adapters/mock/snapshot-store';
import { snapshots } from './schema';
import { ScopedSnapshotSession } from './scoped-session';
import { LocalStorageError } from './errors';

const maxRecords = 1000; // Explicit small local fixture bound, not a production capacity target.

function decodeRows(scope: ScenarioScope, rows: typeof snapshots.$inferSelect[]): readonly StoredSnapshot[] {
  if (rows.length > maxRecords) throw new LocalStorageError('CAPACITY_EXCEEDED', 'Local scenario record limit reached.');
  return Object.freeze(rows.map((row) => {
    const saved = parseSnapshot(row.snapshot);
    assertScope(scope, saved.key.scope);
    if (row.scopeKey !== scenarioKey(scope) || row.namespace !== saved.key.namespace ||
        row.recordId !== saved.key.recordId || row.revision !== saved.revision) {
      throw new MockStateError('CHECKPOINT_INVALID', 'Stored identity differs from the snapshot.');
    }
    return saved;
  }));
}

function safeFailure(error: unknown, committing: boolean): never {
  if (error instanceof FoundationError || error instanceof MockJournalError ||
      error instanceof MockStateError || error instanceof LocalStorageError) throw error;
  throw new LocalStorageError(committing ? 'WRITE_OUTCOME_UNKNOWN' : 'STORAGE_FAILURE',
    committing ? 'Write outcome is unknown. Re-read the original operation before retrying.' : 'Local storage operation failed.');
}

/** No public API or authentication. All writers must use this scenario-scoped transaction boundary. */
export class PgScenarioStore {
  readonly #db: NodePgDatabase;
  constructor(pool: Pool) { this.#db = drizzle({ client: pool, logger: false }); }

  async read(input: ScenarioScope): Promise<readonly StoredSnapshot[]> {
    const scope = parseScenarioScope(input);
    try {
      const rows = await this.#db.select().from(snapshots).where(eq(snapshots.scopeKey, scenarioKey(scope)))
        .orderBy(snapshots.namespace, snapshots.recordId).limit(maxRecords + 1);
      return decodeRows(scope, rows);
    } catch (error) { return safeFailure(error, false); }
  }

  async mutate<T>(input: ScenarioScope, work: (session: ScopedSnapshotSession) => T): Promise<T> {
    const scope = parseScenarioScope(input);
    const identity = scenarioKey(scope);
    // Transaction advisory locks also cover the first insert (there is no row to lock yet).
    const lock = createHash('sha256').update(`play402-local-v1:${identity}`).digest().readBigInt64BE().toString();
    let committing = false;
    try {
      return await this.#db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${lock}::bigint)`);
        const before = decodeRows(scope, await tx.select().from(snapshots).where(eq(snapshots.scopeKey, identity))
          .orderBy(snapshots.namespace, snapshots.recordId).limit(maxRecords + 1));
        const session = new ScopedSnapshotSession(scope, before);
        try {
          const result = work(session);
          if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
            // Callback effects after an await are not part of this transaction workspace.
            void Promise.resolve(result).catch(() => {});
            throw new LocalStorageError('STORAGE_FAILURE', 'Transaction workspace callbacks must be synchronous.');
          }
          const after = session.entries();
          // Seal the captured batch before the first database await. Retained handles cannot
          // make a late in-memory write that looks successful but is absent from this batch.
          session.close();
          if (after.length > maxRecords) throw new LocalStorageError('CAPACITY_EXCEEDED', 'Local scenario record limit reached.');
          const previous = new Map(before.map((entry) => [snapshotKeyId(entry.key), entry]));
          for (const saved of after) {
            const old = previous.get(snapshotKeyId(saved.key));
            if (old?.digest === saved.digest) continue;
            const data = { scopeKey: identity, namespace: saved.key.namespace, recordId: saved.key.recordId,
              revision: saved.revision, snapshot: saved };
            if (!old) {
              const inserted = await tx.insert(snapshots).values(data).onConflictDoNothing().returning({ id: snapshots.recordId });
              if (inserted.length !== 1) throw new MockStateError('STALE_SNAPSHOT', 'Snapshot changed before commit.');
            } else {
              const updated = await tx.update(snapshots).set({ revision: data.revision, snapshot: data.snapshot }).where(and(
                eq(snapshots.scopeKey, identity), eq(snapshots.namespace, data.namespace), eq(snapshots.recordId, data.recordId),
                eq(snapshots.revision, old.revision))).returning({ id: snapshots.recordId });
              if (updated.length !== 1) throw new MockStateError('STALE_SNAPSHOT', 'Snapshot changed before commit.');
            }
          }
          committing = true;
          return result;
        } finally { session.close(); }
      });
    } catch (error) { return safeFailure(error, committing); }
  }
}
