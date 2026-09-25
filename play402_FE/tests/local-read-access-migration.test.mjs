import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { LocalStorageError } from '../src/server/local-pg/errors.ts';
import { migrateReadAccessDatabase } from '../src/server/local-read-adapter/migrate.ts';
import { runReadAccessMigration } from '../scripts/local-read-access-migrate.ts';

const source = await readFile(new URL('../src/server/local-read-adapter/migrations/0001_read_access.sql', import.meta.url), 'utf8');
const digest = createHash('sha256').update(source).digest('hex');
const identitySql = 'select current_database() as db, current_user as role';
const schemaSql = "select 1 from pg_namespace where nspname = 'play402_read_access_v1'";
const migrationSql = 'select version, digest from play402_read_access_v1.migrations';
const insertSql = 'insert into play402_read_access_v1.migrations(version, digest) values (1, $1)';

function fakeOwner({ exists = false, identity = [{ db: 'play402_local', role: 'play402_owner' }],
  migrations = [{ version: 1, digest }], failAt, rollbackFails = false, connectFails = false } = {}) {
  const calls = [], releaseDispositions = [];
  let releases = 0;
  return {
    calls, releaseDispositions,
    get releases() { return releases; },
    async connect() {
      if (connectFails) throw new Error('Sensitive connection information.');
      return {
        async query(sql, parameters) {
          calls.push({ sql, parameters });
          if (sql === failAt || (sql === 'ROLLBACK' && rollbackFails)) throw new Error('Sensitive SQL information.');
          if (sql === identitySql) return { rowCount: identity.length, rows: identity };
          if (sql === schemaSql) return { rowCount: exists ? 1 : 0, rows: exists ? [{}] : [] };
          if (sql === migrationSql) return { rowCount: migrations.length, rows: migrations };
          if (['BEGIN', 'COMMIT', 'ROLLBACK', 'select pg_advisory_xact_lock(402, 8)', source, insertSql].includes(sql)) {
            return { rowCount: 0, rows: [] };
          }
          throw new Error('Unexpected query.');
        },
        release(discard) { releases += 1; releaseDispositions.push(discard); },
      };
    },
  };
}

function sanitizedMismatch(error) {
  assert.ok(error instanceof LocalStorageError);
  assert.equal(error.code, 'MIGRATION_MISMATCH');
  assert.equal(error.message, 'Local read access migration could not be verified or applied.');
  assert.equal(error.cause, undefined);
  return true;
}

test('read access migration applies only the static new namespace under the verified owner and lock', async () => {
  const owner = fakeOwner();
  assert.deepEqual(await migrateReadAccessDatabase(owner), { version: 1, applied: true });
  assert.deepEqual(owner.calls, [
    { sql: 'BEGIN', parameters: undefined },
    { sql: identitySql, parameters: undefined },
    { sql: 'select pg_advisory_xact_lock(402, 8)', parameters: undefined },
    { sql: schemaSql, parameters: undefined },
    { sql: source, parameters: undefined },
    { sql: insertSql, parameters: [digest] },
    { sql: 'COMMIT', parameters: undefined },
  ]);
  assert.equal(owner.releases, 1);
  assert.deepEqual(owner.releaseDispositions, [false]);
});

test('read access migration rerun verifies its checksum without applying SQL or inserting records', async () => {
  const owner = fakeOwner({ exists: true });
  assert.deepEqual(await migrateReadAccessDatabase(owner), { version: 1, applied: false });
  assert.deepEqual(owner.calls.map(({ sql }) => sql), ['BEGIN', identitySql,
    'select pg_advisory_xact_lock(402, 8)', schemaSql, migrationSql, 'COMMIT']);
  assert.equal(owner.releases, 1);
  assert.deepEqual(owner.releaseDispositions, [false]);
});

test('read access migration rejects wrong database, wrong owner, or ambiguous identity before schema access', async () => {
  for (const identity of [[], [{ db: 'other_database', role: 'play402_owner' }],
    [{ db: 'play402_local', role: 'play402_app' }],
    [{ db: 'play402_local', role: 'play402_owner' }, { db: 'play402_local', role: 'play402_owner' }]]) {
    const owner = fakeOwner({ identity });
    await assert.rejects(migrateReadAccessDatabase(owner), sanitizedMismatch);
    assert.deepEqual(owner.calls.map(({ sql }) => sql), ['BEGIN', identitySql, 'ROLLBACK']);
    assert.equal(owner.releases, 1);
    assert.deepEqual(owner.releaseDispositions, [false]);
  }
});

test('read access migration never repairs missing, changed, duplicate, or unknown migration history', async () => {
  for (const migrations of [[], [{ version: 1, digest: '0'.repeat(64) }], [{ version: 2, digest }],
    [{ version: 1, digest }, { version: 1, digest }]]) {
    const owner = fakeOwner({ exists: true, migrations });
    await assert.rejects(migrateReadAccessDatabase(owner), sanitizedMismatch);
    assert.equal(owner.calls.at(-1).sql, 'ROLLBACK');
    assert.ok(owner.calls.every(({ sql }) => sql !== source && sql !== insertSql && sql !== 'COMMIT'));
    assert.equal(owner.releases, 1);
    assert.deepEqual(owner.releaseDispositions, [false]);
  }
});

test('read access migration rolls back each precommit failure and sanitizes the failure without retrying', async () => {
  for (const failAt of ['BEGIN', identitySql, 'select pg_advisory_xact_lock(402, 8)', schemaSql, source, insertSql]) {
    const owner = fakeOwner({ failAt });
    await assert.rejects(migrateReadAccessDatabase(owner), sanitizedMismatch);
    assert.equal(owner.calls.at(-1).sql, 'ROLLBACK');
    assert.equal(owner.calls.filter(({ sql }) => sql === failAt).length, 1);
    assert.equal(owner.releases, 1);
    assert.deepEqual(owner.releaseDispositions, [false]);
  }
  const existing = fakeOwner({ exists: true, failAt: migrationSql });
  await assert.rejects(migrateReadAccessDatabase(existing), sanitizedMismatch);
  assert.equal(existing.calls.at(-1).sql, 'ROLLBACK');
  assert.equal(existing.releases, 1);
  assert.deepEqual(existing.releaseDispositions, [false]);
});

test('read access migration discards failed commit connections without rollback, retry, or a claimed outcome', async () => {
  for (const exists of [false, true]) {
    const owner = fakeOwner({ exists, failAt: 'COMMIT' });
    await assert.rejects(migrateReadAccessDatabase(owner), error => {
      assert.ok(error instanceof LocalStorageError);
      assert.equal(error.code, 'MIGRATION_MISMATCH');
      assert.equal(error.message, 'Local read access migration outcome is unknown. Verify the original migration before retrying.');
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(owner.calls.at(-1).sql, 'COMMIT');
    assert.equal(owner.calls.filter(({ sql }) => sql === 'COMMIT').length, 1);
    assert.equal(owner.calls.filter(({ sql }) => sql === source).length, exists ? 0 : 1);
    assert.ok(owner.calls.every(({ sql }) => sql !== 'ROLLBACK'));
    assert.equal(owner.releases, 1);
    assert.deepEqual(owner.releaseDispositions, [true]);
  }
});

test('read access migration sanitizes connection and rollback failures', async () => {
  const disconnected = fakeOwner({ connectFails: true });
  await assert.rejects(migrateReadAccessDatabase(disconnected), sanitizedMismatch);
  assert.deepEqual(disconnected.calls, []);
  assert.equal(disconnected.releases, 0);
  assert.deepEqual(disconnected.releaseDispositions, []);
  const rollbackFailure = fakeOwner({ failAt: source, rollbackFails: true });
  await assert.rejects(migrateReadAccessDatabase(rollbackFailure), sanitizedMismatch);
  assert.equal(rollbackFailure.calls.at(-1).sql, 'ROLLBACK');
  assert.equal(rollbackFailure.releases, 1);
  assert.deepEqual(rollbackFailure.releaseDispositions, [true]);
});

test('read access static SQL has bounded state and only new namespace grants for the existing app role', () => {
  assert.match(source, /CREATE SCHEMA play402_read_access_v1;/);
  assert.match(source, /realm_key text PRIMARY KEY CHECK \(length\(realm_key\) BETWEEN 1 AND 2048\)/);
  assert.match(source, /config_digest text NOT NULL CHECK \(config_digest ~ '\^\[a-f0-9\]\{64\}\$'\)/);
  assert.match(source, /revision bigint NOT NULL CHECK \(revision BETWEEN 0 AND 9007199254740991\)/);
  assert.match(source, /state jsonb NOT NULL CHECK \(jsonb_typeof\(state\) = 'object'\)/);
  assert.match(source, /REVOKE ALL ON SCHEMA play402_read_access_v1 FROM PUBLIC;/);
  assert.match(source, /REVOKE ALL ON ALL TABLES IN SCHEMA play402_read_access_v1 FROM PUBLIC;/);
  assert.deepEqual(source.split('\n').filter(line => line.startsWith('GRANT ')), [
    'GRANT USAGE ON SCHEMA play402_read_access_v1 TO play402_app;',
    'GRANT SELECT, INSERT, UPDATE ON play402_read_access_v1.access_states TO play402_app;',
    'GRANT SELECT ON play402_read_access_v1.migrations TO play402_app;',
  ]);
  assert.doesNotMatch(source, /\b(?:DROP|DELETE|TRUNCATE|ALTER|ROLE|DATABASE|TIMESTAMP|TTL)\b/i);
  assert.doesNotMatch(source, /play402_local_v1|\bpublic\./i);
});

test('read access migration command rejects missing, extra, and cloud-like arguments before opening storage', async () => {
  for (const args of [[], ['--apply'], ['--apply-local-only', 'extra'], ['--apply-local-only', '--url=https://example.invalid']]) {
    await assert.rejects(runReadAccessMigration(args), { message: 'Expected only --apply-local-only.' });
  }
});

test('read access migration is not added to automatic development, build, or test scripts', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const command of Object.values(manifest.scripts)) {
    assert.doesNotMatch(command, /local-read-access-migrate|apply-local-only/);
  }
});
