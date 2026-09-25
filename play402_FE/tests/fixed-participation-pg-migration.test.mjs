import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { approvedCatalog, fakeOwnerPool, migrationSql, migrationHash } from './fixed-participation-pg-migration-fixtures.mjs';

const require = createRequire(import.meta.url);
const { migrateFixedViewDatabase } = require('../src/server/fixed-participation-pg/index.ts');
const { failureInfo } = require('../src/server/fixed-participation-view/errors.ts');

function safeFailure(status = 'storage-failure') {
  return error => {
    assert.equal(failureInfo(error)?.status, status);
    assert.doesNotMatch(String(error), /private|provider|sensitive/);
    return true;
  };
}

async function rejectsDrift(change) {
  const catalog = approvedCatalog(); change(catalog);
  const pool = fakeOwnerPool({ catalog });
  await assert.rejects(migrateFixedViewDatabase(pool), safeFailure());
  assert.equal(pool.calls.at(-1).kind, 'rollback');
  assert.equal(pool.calls.some(call => ['create', 'record', 'migration', 'commit'].includes(call.kind)), false);
  assert.deepEqual(pool.releases, [false]);
}

test('PGM01 an exact existing schema is verified without repair or another migration write', async () => {
  const pool = fakeOwnerPool();
  assert.deepEqual(await migrateFixedViewDatabase(pool), { version: 1, applied: false });
  assert.deepEqual(pool.calls.map(call => call.kind), ['identity', 'begin', 'lock', 'exists',
    'owner', 'tables', 'columns', 'constraints', 'indexes', 'acl', 'version', 'effective', 'migration', 'commit']);
  assert.deepEqual(pool.releases, [false]); assert.equal(pool.connects, 1);
  assert.match(pool.calls.find(call => call.kind === 'effective').sql, /MAINTAIN/);
});

test('PGM02 an absent schema uses exactly the approved SQL and its independently computed digest', async () => {
  const pool = fakeOwnerPool({ existing: false });
  assert.deepEqual(await migrateFixedViewDatabase(pool), { version: 1, applied: true });
  assert.equal(pool.calls.filter(call => call.kind === 'create').length, 1);
  assert.equal(pool.calls.find(call => call.kind === 'create').sql, migrationSql);
  assert.deepEqual(pool.calls.find(call => call.kind === 'record').parameters, [migrationHash]);
  assert.equal(pool.calls.some(call => call.kind === 'migration'), false);
  assert.equal(pool.calls.at(-1).kind, 'commit'); assert.deepEqual(pool.releases, [false]);
});

test('PGM03 wrong database or migration role never begins or repairs a schema', async () => {
  for (const identity of [[], [{ db: 'other', role: 'play402_owner' }],
    [{ db: 'play402_local', role: 'play402_app' }],
    [{ db: 'play402_local', role: 'play402_owner' }, { db: 'play402_local', role: 'play402_owner' }]]) {
    const pool = fakeOwnerPool({ identity });
    await assert.rejects(migrateFixedViewDatabase(pool), safeFailure());
    assert.deepEqual(pool.calls.map(call => call.kind), ['identity']);
    assert.deepEqual(pool.releases, [false]);
  }
});

test('PGM04 absent duplicate or mismatching migration markers fail without repair', async () => {
  for (const migrationRows of [[], [{ version: 2, digest: migrationHash }], [{ version: '1', digest: migrationHash }],
    [{ version: 1, digest: 'b'.repeat(64) }], [{ version: 1, digest: migrationHash }, { version: 1, digest: migrationHash }]]) {
    const pool = fakeOwnerPool({ migrationRows });
    await assert.rejects(migrateFixedViewDatabase(pool), safeFailure());
    assert.equal(pool.calls.at(-1).kind, 'rollback');
    assert.equal(pool.calls.some(call => ['create', 'record', 'commit'].includes(call.kind)), false);
  }
});

test('PGM05 schema and table ownership persistence triggers rules RLS and column ACL drift reject individually', async () => {
  await rejectsDrift(catalog => { catalog.owner[0].owner = 'play402_app'; });
  await rejectsDrift(catalog => { catalog.owner = []; });
  for (let index = 0; index < 2; index++) {
    for (const [field, value] of Object.entries({ owner: 'other', relkind: 'v', relpersistence: 'u',
      relrowsecurity: true, relforcerowsecurity: true, has_user_triggers: true, has_rules: true, has_column_acl: true })) {
      await rejectsDrift(catalog => { catalog.tables[index][field] = value; });
    }
  }
  await rejectsDrift(catalog => { catalog.tables.push({ ...catalog.tables[0], table_name: 'tasks' }); });
  await rejectsDrift(catalog => { catalog.tables[1] = { ...catalog.tables[0] }; });
});

test('PGM06 every required column type nullability ordinal default identity and generation is pinned', async () => {
  for (let index = 0; index < 8; index++) {
    for (const [field, value] of Object.entries({ data_type: 'jsonb', not_null: false, ordinal: 99,
      default_expression: '42', identity: 'a', generated: 's' })) {
      await rejectsDrift(catalog => { catalog.columns[index][field] = value; });
    }
  }
  await rejectsDrift(catalog => { catalog.columns.pop(); });
  await rejectsDrift(catalog => { catalog.columns.push({ ...catalog.columns.at(-1), column_name: 'extra' }); });
});

test('PGM07 primary unique and check constraints reject omission deferral invalidity and altered definitions', async () => {
  for (let index = 0; index < 11; index++) {
    await rejectsDrift(catalog => { catalog.constraints.splice(index, 1); });
    for (const [field, value] of Object.entries({ validated: false, deferrable: true, deferred: true,
      constraint_type: 'f', definition: 'CHECK (true)' })) {
      await rejectsDrift(catalog => { catalog.constraints[index][field] = value; });
    }
  }
  for (const [name, from, to] of [
    ['view_states_realm_slot_check', '128', '129'],
    ['view_states_revision_check', '9007199254740991', '9223372036854775807'],
    ['view_states_state_text_check', '16777216', '16777217'],
    ['view_states_state_digest_check', 'a-f', 'A-F'],
    ['view_states_realm_id_check', 'A-Za-z', 'a-za-z'],
  ]) {
    await rejectsDrift(catalog => {
      const row = catalog.constraints.find(row => row.constraint_name === name);
      row.definition = row.definition.replace(from, to);
    });
  }
  await rejectsDrift(catalog => { catalog.constraints[1] = { ...catalog.constraints[0] }; });
});

test('PGM08 all three backing indexes must remain exact valid ready unique and correctly keyed', async () => {
  for (let index = 0; index < 3; index++) {
    for (const field of ['is_unique', 'is_primary', 'is_valid', 'is_ready']) {
      await rejectsDrift(catalog => { catalog.indexes[index][field] = !catalog.indexes[index][field]; });
    }
    await rejectsDrift(catalog => { catalog.indexes[index].definition += ' WHERE false'; });
    await rejectsDrift(catalog => { catalog.indexes.splice(index, 1); });
  }
  await rejectsDrift(catalog => { catalog.indexes[2] = { ...catalog.indexes[0] }; });
  await rejectsDrift(catalog => { catalog.indexes.push({ ...catalog.indexes[0], index_name: 'extra_index' }); });
});

test('PGM09 direct ACLs reject PUBLIC other roles grant options wrong grantors and surplus rights', async () => {
  for (let index = 0; index < 5; index++) {
    await rejectsDrift(catalog => { catalog.acl.splice(index, 1); });
    for (const [field, value] of Object.entries({ grantee: 'PUBLIC', grantor: 'other', is_grantable: true,
      privilege_type: 'DELETE', object_name: 'other' })) {
      await rejectsDrift(catalog => { catalog.acl[index][field] = value; });
    }
  }
  for (const grantee of ['PUBLIC', 'other', 'play402_app']) {
    await rejectsDrift(catalog => { catalog.acl.push({ ...catalog.acl[4], grantee, privilege_type: 'TRUNCATE' }); });
  }
  await rejectsDrift(catalog => { catalog.acl.push({ ...catalog.acl[0] }); });
});

test('PGM10 every effective application permission and grant option including PG18 MAINTAIN is pinned', async () => {
  for (let index = 0; index < 18; index++) {
    await rejectsDrift(catalog => { catalog.effective[index].allowed = !catalog.effective[index].allowed; });
    await rejectsDrift(catalog => { catalog.effective[index].grantable = true; });
  }
  await rejectsDrift(catalog => { catalog.effective.pop(); });
  await rejectsDrift(catalog => { catalog.effective[1] = { ...catalog.effective[0] }; });
});

test('PGM11 malformed server versions reject rather than omit privilege checks', async () => {
  for (const version of [[], [{ server_version_num: '180000' }], [{ server_version_num: 99999 }],
    [{ server_version_num: 180000.1 }], [{ server_version_num: 180000 }, { server_version_num: 180000 }]]) {
    await rejectsDrift(catalog => { catalog.version = version; });
  }
});

test('PGM12 failed creation verification or migration marker insertion rolls back without retry', async () => {
  for (const options of [{ failAt: 'create' }, { failAt: 'record' }, { recordCount: 0 },
    { recordCount: 2 }, { failAt: 'columns' }]) {
    const pool = fakeOwnerPool({ existing: false, ...options });
    await assert.rejects(migrateFixedViewDatabase(pool), safeFailure());
    assert.equal(pool.calls.at(-1).kind, 'rollback');
    assert.equal(pool.calls.some(call => call.kind === 'commit'), false);
    assert.equal(pool.connects, 1); assert.deepEqual(pool.releases, [false]);
  }
});

test('PGM13 rollback failure discards the client while preserving safe failure', async () => {
  const pool = fakeOwnerPool({ failAt: 'constraints', rollbackFails: true });
  await assert.rejects(migrateFixedViewDatabase(pool), safeFailure());
  assert.equal(pool.calls.at(-1).kind, 'rollback'); assert.deepEqual(pool.releases, [true]);
});

test('PGM14 migration COMMIT uncertainty discards without rollback repair or automatic retry', async () => {
  for (const existing of [false, true]) {
    const pool = fakeOwnerPool({ existing, failAt: 'commit' });
    await assert.rejects(migrateFixedViewDatabase(pool), safeFailure('outcome-unknown'));
    assert.equal(pool.calls.at(-1).kind, 'commit');
    assert.equal(pool.calls.filter(call => call.kind === 'commit').length, 1);
    assert.equal(pool.calls.some(call => call.kind === 'rollback'), false);
    assert.equal(pool.connects, 1); assert.deepEqual(pool.releases, [true]);
  }
});

test('PGM15 column and expression casts cannot be erased as harmless literal deparser formatting', async () => {
  for (const [name, from, to] of [
    ['view_states_revision_check', 'revision >=', 'revision::integer >='],
    ['view_states_revision_check', 'revision >=', '(revision)::integer >='],
    ['view_states_realm_slot_check', 'realm_slot >=', 'realm_slot::bigint >='],
    ['view_states_state_text_check', 'octet_length(state_text) >=', 'octet_length(state_text)::integer >='],
    ['view_states_state_text_check', 'octet_length(state_text)', 'octet_length(state_text::text)'],
    ['view_states_state_digest_check', 'state_digest ~', 'state_digest::text ~'],
  ]) {
    await rejectsDrift(catalog => {
      const row = catalog.constraints.find(row => row.constraint_name === name);
      assert.ok(row.definition.includes(from));
      row.definition = row.definition.replace(from, to);
    });
  }
  await rejectsDrift(catalog => {
    catalog.indexes[2].definition = 'CREATE UNIQUE INDEX view_states_realm_id_key ON play402_fixed_views_v1.view_states USING btree ((realm_id::text))';
  });
});

test('PGM16 external inheritance parents children and partition membership fail before selecting stored data', async () => {
  for (let index = 0; index < 2; index++) {
    for (const field of ['has_inheritance_parent', 'has_inheritance_child', 'relispartition']) {
      await rejectsDrift(catalog => { catalog.tables[index][field] = true; });
      await rejectsDrift(catalog => { delete catalog.tables[index][field]; });
    }
  }
  const pool = fakeOwnerPool();
  assert.deepEqual(await migrateFixedViewDatabase(pool), { version: 1, applied: false });
  const sql = pool.calls.find(call => call.kind === 'tables').sql;
  assert.match(sql, /\bc\.relispartition\b/i);
  // Relationship discovery cannot restrict the other relation to this schema.
  assert.match(sql, /exists\s*\(\s*select\s+1\s+from\s+pg_inherits\s+\w+\s+where\s+\w+\.inhrelid\s*=\s*c\.oid\s*\)\s+as\s+has_inheritance_parent/i);
  assert.match(sql, /exists\s*\(\s*select\s+1\s+from\s+pg_inherits\s+\w+\s+where\s+\w+\.inhparent\s*=\s*c\.oid\s*\)\s+as\s+has_inheritance_child/i);
});

test('PGM17 every column retains its type-default collation rather than trusting the displayed type alone', async () => {
  for (let index = 0; index < 8; index++) {
    for (const value of [false, undefined, null, 'true', 1]) {
      await rejectsDrift(catalog => {
        if (value === undefined) delete catalog.columns[index].default_collation;
        else catalog.columns[index].default_collation = value;
      });
    }
  }
  const pool = fakeOwnerPool();
  assert.deepEqual(await migrateFixedViewDatabase(pool), { version: 1, applied: false });
  const sql = pool.calls.find(call => call.kind === 'columns').sql;
  assert.match(sql, /join\s+pg_type\s+t\s+on\s+t\.oid\s*=\s*a\.atttypid/i);
  assert.match(sql, /a\.attcollation\s*=\s*t\.typcollation\s+as\s+default_collation/i);
});
