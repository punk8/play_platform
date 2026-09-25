import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export const migrationSql = readFileSync(new URL('../src/server/fixed-participation-pg/migrations/0001_fixed_views.sql', import.meta.url), 'utf8');
export const migrationHash = createHash('sha256').update(migrationSql).digest('hex');

/** Independently specified catalog evidence for the approved two-table migration. */
export function approvedCatalog() {
  const columns = [
    ['migrations', 'version', 'integer', 1], ['migrations', 'digest', 'text', 2],
    ['view_states', 'realm_slot', 'integer', 1], ['view_states', 'realm_id', 'text', 2],
    ['view_states', 'config_digest', 'text', 3], ['view_states', 'revision', 'bigint', 4],
    ['view_states', 'state_digest', 'text', 5], ['view_states', 'state_text', 'text', 6],
  ].map(([table_name, column_name, data_type, ordinal]) => ({ table_name, column_name, data_type,
    ordinal, not_null: true, identity: '', generated: '', default_expression: null, default_collation: true }));
  const constraints = [
    ['migrations', 'migrations_pkey', 'p', 'PRIMARY KEY (version)'],
    ['migrations', 'migrations_version_check', 'c', 'CHECK ((version = 1))'],
    ['migrations', 'migrations_digest_check', 'c', "CHECK ((digest ~ '^[a-f0-9]{64}$'::text))"],
    ['view_states', 'view_states_pkey', 'p', 'PRIMARY KEY (realm_slot)'],
    ['view_states', 'view_states_realm_id_key', 'u', 'UNIQUE (realm_id)'],
    ['view_states', 'view_states_realm_slot_check', 'c', 'CHECK (((realm_slot >= 1) AND (realm_slot <= 128)))'],
    ['view_states', 'view_states_realm_id_check', 'c', "CHECK (((length(realm_id) >= 1) AND (length(realm_id) <= 128) AND (realm_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text)))"],
    ['view_states', 'view_states_config_digest_check', 'c', "CHECK ((config_digest ~ '^[a-f0-9]{64}$'::text))"],
    ['view_states', 'view_states_revision_check', 'c', "CHECK (((revision >= 1) AND (revision <= '9007199254740991'::bigint)))"],
    ['view_states', 'view_states_state_digest_check', 'c', "CHECK ((state_digest ~ '^[a-f0-9]{64}$'::text))"],
    ['view_states', 'view_states_state_text_check', 'c', 'CHECK (((octet_length(state_text) >= 1) AND (octet_length(state_text) <= 16777216)))'],
  ].map(([table_name, constraint_name, constraint_type, definition]) => ({ table_name, constraint_name,
    constraint_type, definition, validated: true, deferrable: false, deferred: false }));
  const indexes = [
    ['migrations', 'migrations_pkey', 'version', true],
    ['view_states', 'view_states_pkey', 'realm_slot', true],
    ['view_states', 'view_states_realm_id_key', 'realm_id', false],
  ].map(([table_name, index_name, column, is_primary]) => ({ table_name, index_name,
    is_primary, is_unique: true, is_valid: true, is_ready: true,
    definition: `CREATE UNIQUE INDEX ${index_name} ON play402_fixed_views_v1.${table_name} USING btree (${column})` }));
  const allowed = [
    ['schema', 'play402_fixed_views_v1', 'USAGE'], ['table', 'migrations', 'SELECT'],
    ['table', 'view_states', 'SELECT'], ['table', 'view_states', 'INSERT'], ['table', 'view_states', 'UPDATE'],
  ];
  const effective = [
    { object_type: 'schema', object_name: 'play402_fixed_views_v1', privilege: 'USAGE', allowed: true, grantable: false },
    { object_type: 'schema', object_name: 'play402_fixed_views_v1', privilege: 'CREATE', allowed: false, grantable: false },
  ];
  for (const object_name of ['migrations', 'view_states']) {
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
      effective.push({ object_type: 'table', object_name, privilege,
        allowed: privilege === 'SELECT' || (object_name === 'view_states' && ['INSERT', 'UPDATE'].includes(privilege)), grantable: false });
    }
  }
  return {
    owner: [{ owner: 'play402_owner' }],
    tables: ['migrations', 'view_states'].map(table_name => ({ table_name, relkind: 'r', relpersistence: 'p',
      owner: 'play402_owner', relrowsecurity: false, relforcerowsecurity: false, relispartition: false,
      has_inheritance_parent: false, has_inheritance_child: false,
      has_user_triggers: false, has_rules: false, has_column_acl: false })),
    columns, constraints, indexes,
    acl: allowed.map(([object_type, object_name, privilege_type]) => ({ object_type, object_name,
      privilege_type, grantee: 'play402_app', grantor: 'play402_owner', is_grantable: false })),
    version: [{ server_version_num: 180000 }], effective,
  };
}

/** Catalog response double only: no SQL engine, real connection, or migration effects. */
export function fakeOwnerPool(options = {}) {
  const catalog = options.catalog ?? approvedCatalog(), calls = [], releases = [];
  let connects = 0;
  return {
    calls, releases, catalog,
    get connects() { return connects; },
    async connect() {
      connects++;
      if (options.connectFails) throw Error('private owner connection');
      return {
        async query(sql, parameters = []) {
          const normalized = sql.trim().replace(/\s+/g, ' ').toLowerCase();
          let kind;
          if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') kind = normalized;
          else if (normalized.includes('current_database()')) kind = 'identity';
          else if (normalized.includes('pg_advisory_xact_lock')) kind = 'lock';
          else if (normalized.startsWith('create schema')) kind = 'create';
          else if (normalized.startsWith('insert into play402_fixed_views_v1.migrations')) kind = 'record';
          else if (/^select version,\s*digest from play402_fixed_views_v1\.migrations/.test(normalized)) kind = 'migration';
          else if (normalized.includes('aclexplode')) kind = 'acl';
          else if (normalized.includes('has_schema_privilege')) kind = 'effective';
          else if (normalized.includes('server_version_num')) kind = 'version';
          else if (normalized.includes('pg_get_userbyid(nspowner)')) kind = 'owner';
          else if (normalized.startsWith('select 1 from pg_namespace')) kind = 'exists';
          else if (normalized.includes('from pg_constraint con')) kind = 'constraints';
          else if (normalized.includes('from pg_index x')) kind = 'indexes';
          else if (normalized.includes('from pg_attribute a join pg_class')) kind = 'columns';
          else if (normalized.includes('from pg_class c join pg_namespace')) kind = 'tables';
          else assert.fail(`Unexpected migration SQL in independent double: ${sql}`);
          calls.push({ kind, sql, parameters: structuredClone(parameters) });
          if (options.failAt === kind || (kind === 'rollback' && options.rollbackFails)) throw Error(`private ${kind} details`);
          let rows = [];
          if (kind === 'identity') rows = options.identity ?? [{ db: 'play402_local', role: 'play402_owner' }];
          else if (kind === 'exists') rows = options.existing === false ? [] : [{ '?column?': 1 }];
          else if (kind === 'migration') rows = options.migrationRows ?? [{ version: 1, digest: migrationHash }];
          else if (kind in catalog) rows = catalog[kind];
          return { rows: structuredClone(rows), rowCount: kind === 'record' ? (options.recordCount ?? 1) : rows.length };
        },
        release(discard = false) { releases.push(discard); },
      };
    },
  };
}
