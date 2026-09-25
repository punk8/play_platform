import type { PoolClient } from 'pg';

export const migrationDigest = 'e96e3ed43fd383eee070fbf819886f39833bd71874fa012921a43b14c1d51dae';
const schema = 'play402_fixed_views_v1';
const mismatch = (): never => { throw new Error('Fixed view schema verification failed.'); };

const expectedColumns = [
  ['migrations', 'version', 'integer'], ['migrations', 'digest', 'text'],
  ['view_states', 'realm_slot', 'integer'], ['view_states', 'realm_id', 'text'],
  ['view_states', 'config_digest', 'text'], ['view_states', 'revision', 'bigint'],
  ['view_states', 'state_digest', 'text'], ['view_states', 'state_text', 'text'],
] as const;

const expectedConstraints = [
  ['migrations', 'migrations_pkey', 'p', 'PRIMARY KEY (version)'],
  ['migrations', 'migrations_version_check', 'c', 'CHECK (version = 1)'],
  ['migrations', 'migrations_digest_check', 'c', "CHECK (digest ~ '^[a-f0-9]{64}$')"],
  ['view_states', 'view_states_pkey', 'p', 'PRIMARY KEY (realm_slot)'],
  ['view_states', 'view_states_realm_id_key', 'u', 'UNIQUE (realm_id)'],
  ['view_states', 'view_states_realm_slot_check', 'c', 'CHECK (realm_slot >= 1 AND realm_slot <= 128)'],
  ['view_states', 'view_states_realm_id_check', 'c', "CHECK (length(realm_id) >= 1 AND length(realm_id) <= 128 AND realm_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')"],
  ['view_states', 'view_states_config_digest_check', 'c', "CHECK (config_digest ~ '^[a-f0-9]{64}$')"],
  ['view_states', 'view_states_revision_check', 'c', 'CHECK (revision >= 1 AND revision <= 9007199254740991)'],
  ['view_states', 'view_states_state_digest_check', 'c', "CHECK (state_digest ~ '^[a-f0-9]{64}$')"],
  ['view_states', 'view_states_state_text_check', 'c', 'CHECK (octet_length(state_text) >= 1 AND octet_length(state_text) <= 16777216)'],
] as const;

/** Ignore only server formatting outside literals, never change a regular expression's case. */
function normalizedDefinition(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) return mismatch();
  const parts = value.split(/('(?:''|[^'])*')/);
  for (let index = 1; index < parts.length; index += 2) {
    const annotation = /^\s*::\s*(text|bigint|integer)\b/.exec(parts[index + 1] ?? '');
    if (!annotation) continue;
    const literal = parts[index];
    if (annotation[1] === 'text') {
      parts[index + 1] = parts[index + 1].slice(annotation[0].length);
    } else if (/^'(0|[1-9][0-9]*)'$/.test(literal)) {
      const digits = literal.slice(1, -1), integer = BigInt(digits);
      const ceiling = BigInt(annotation[1] === 'integer' ? '2147483647' : '9223372036854775807');
      if (integer <= ceiling) {
        // The deparser may quote an integer constant; no column or expression cast is removed.
        parts[index] = digits;
        parts[index + 1] = parts[index + 1].slice(annotation[0].length);
      }
    }
  }
  return parts.map((part, index) => index % 2 ? part : part.replace(/\s+/g, '').replace(/[()]/g, '')).join('');
}

function exactRows(rows: readonly Record<string, unknown>[], count: number) {
  if (rows.length !== count) return mismatch();
}

/** Verify existing structure and rights without repairing or broadening any permissions. */
export async function verifyFixedViewSchema(client: PoolClient) {
  const namespace = await client.query("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'play402_fixed_views_v1'");
  exactRows(namespace.rows, 1);
  if (namespace.rows[0].owner !== 'play402_owner') return mismatch();

  const tables = await client.query(`select c.relname as table_name, c.relkind, c.relpersistence, c.relispartition,
    pg_get_userbyid(c.relowner) as owner, c.relrowsecurity, c.relforcerowsecurity,
    exists(select 1 from pg_inherits h where h.inhrelid = c.oid) as has_inheritance_parent,
    exists(select 1 from pg_inherits h where h.inhparent = c.oid) as has_inheritance_child,
    exists(select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal) as has_user_triggers,
    exists(select 1 from pg_rewrite r where r.ev_class = c.oid) as has_rules,
    exists(select 1 from pg_attribute a where a.attrelid = c.oid and a.attacl is not null) as has_column_acl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'play402_fixed_views_v1' and c.relkind not in ('i', 'I') order by c.relname`);
  exactRows(tables.rows, 2);
  const tableNames = new Set<string>();
  for (const row of tables.rows) {
    if ((row.table_name !== 'migrations' && row.table_name !== 'view_states') || tableNames.has(row.table_name) ||
        row.relkind !== 'r' || row.relpersistence !== 'p' || row.owner !== 'play402_owner' ||
        row.relispartition !== false || row.has_inheritance_parent !== false || row.has_inheritance_child !== false ||
        row.relrowsecurity !== false || row.relforcerowsecurity !== false || row.has_user_triggers !== false ||
        row.has_rules !== false || row.has_column_acl !== false) return mismatch();
    tableNames.add(row.table_name);
  }

  const columns = await client.query(`select c.relname as table_name, a.attname as column_name,
    format_type(a.atttypid, a.atttypmod) as data_type, a.attnotnull as not_null, a.attnum as ordinal,
    a.attidentity as identity, a.attgenerated as generated, pg_get_expr(d.adbin, d.adrelid) as default_expression,
    a.attcollation = t.typcollation as default_collation
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    join pg_type t on t.oid = a.atttypid
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where n.nspname = 'play402_fixed_views_v1' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`);
  exactRows(columns.rows, expectedColumns.length);
  for (const [index, [table, name, type]] of expectedColumns.entries()) {
    const row = columns.rows[index], ordinal = table === 'migrations' ? index + 1 : index - 1;
    if (row.table_name !== table || row.column_name !== name || row.data_type !== type || row.not_null !== true ||
        row.ordinal !== ordinal || row.identity !== '' || row.generated !== '' || row.default_expression !== null ||
        row.default_collation !== true) return mismatch();
  }

  const constraints = await client.query(`select c.relname as table_name, con.conname as constraint_name,
    con.contype as constraint_type, pg_get_constraintdef(con.oid) as definition, con.convalidated as validated,
    con.condeferrable as deferrable, con.condeferred as deferred
    from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'play402_fixed_views_v1' and con.contype <> 'n' order by c.relname, con.conname`);
  exactRows(constraints.rows, expectedConstraints.length);
  const constraintNames = new Set<string>();
  for (const row of constraints.rows) {
    const expected = expectedConstraints.find(value => value[0] === row.table_name && value[1] === row.constraint_name);
    const key = String(row.table_name) + ':' + String(row.constraint_name);
    if (!expected || constraintNames.has(key) || row.constraint_type !== expected[2] ||
        normalizedDefinition(row.definition) !== normalizedDefinition(expected[3]) || row.validated !== true ||
        row.deferrable !== false || row.deferred !== false) return mismatch();
    constraintNames.add(key);
  }

  const indexes = await client.query(`select c.relname as table_name, i.relname as index_name, x.indisunique as is_unique,
    x.indisprimary as is_primary, x.indisvalid as is_valid, x.indisready as is_ready, pg_get_indexdef(i.oid) as definition
    from pg_index x join pg_class c on c.oid = x.indrelid join pg_class i on i.oid = x.indexrelid
    join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'play402_fixed_views_v1' order by c.relname, i.relname`);
  exactRows(indexes.rows, 3);
  const indexNames = new Set<string>();
  for (const row of indexes.rows) {
    const definitions: Record<string, readonly [string, string, boolean]> = {
      migrations_pkey: ['migrations', 'version', true], view_states_pkey: ['view_states', 'realm_slot', true],
      view_states_realm_id_key: ['view_states', 'realm_id', false],
    };
    const expected = typeof row.index_name === 'string' ? definitions[row.index_name] : undefined;
    if (!expected || indexNames.has(row.index_name as string) || row.table_name !== expected[0] || row.is_unique !== true ||
        row.is_primary !== expected[2] || row.is_valid !== true || row.is_ready !== true ||
        normalizedDefinition(row.definition) !== normalizedDefinition(`CREATE UNIQUE INDEX ${row.index_name} ON ${schema}.${expected[0]} USING btree (${expected[1]})`)) return mismatch();
    indexNames.add(row.index_name as string);
  }

  const acl = await client.query(`select 'schema' as object_type, n.nspname as object_name,
    case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
    pg_get_userbyid(a.grantor) as grantor, a.privilege_type, a.is_grantable
    from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
    where n.nspname = 'play402_fixed_views_v1'
    union all select 'table', c.relname, case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,
    pg_get_userbyid(a.grantor), a.privilege_type, a.is_grantable
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    where n.nspname = 'play402_fixed_views_v1' and c.relkind = 'r'`);
  const appGrants = new Set<string>();
  const required = new Set(['schema:play402_fixed_views_v1:USAGE', 'table:migrations:SELECT',
    'table:view_states:SELECT', 'table:view_states:INSERT', 'table:view_states:UPDATE']);
  for (const row of acl.rows) {
    const knownObject = row.object_type === 'schema' ? row.object_name === schema
      : row.object_type === 'table' && (row.object_name === 'migrations' || row.object_name === 'view_states');
    if (!knownObject || row.grantor !== 'play402_owner') return mismatch();
    if (row.grantee === 'play402_owner') continue;
    const key = String(row.object_type) + ':' + String(row.object_name) + ':' + String(row.privilege_type);
    if (row.grantee !== 'play402_app' || row.is_grantable !== false || !required.has(key) || appGrants.has(key)) return mismatch();
    appGrants.add(key);
  }
  if (appGrants.size !== required.size) return mismatch();

  const version = await client.query("select current_setting('server_version_num')::integer as server_version_num");
  exactRows(version.rows, 1);
  const versionNumber: unknown = version.rows[0].server_version_num;
  if (typeof versionNumber !== 'number' || !Number.isSafeInteger(versionNumber) || versionNumber < 100000) return mismatch();
  const tablePrivileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER',
    ...(versionNumber >= 170000 ? ['MAINTAIN'] : [])];
  const entries = [['schema', schema, 'USAGE'], ['schema', schema, 'CREATE'],
    ...['migrations', 'view_states'].flatMap(name => tablePrivileges.map(privilege => ['table', name, privilege]))];
  // All identifiers and privilege words below are module constants, never caller input.
  const tuples = entries.map(entry => '(' + entry.map(value => `'${value}'`).join(',') + ')').join(',');
  const effective = await client.query(`select p.object_type, p.object_name, p.privilege,
    case when p.object_type = 'schema' then has_schema_privilege('play402_app', p.object_name, p.privilege)
    else has_table_privilege('play402_app', 'play402_fixed_views_v1.' || p.object_name, p.privilege) end as allowed,
    case when p.object_type = 'schema' then has_schema_privilege('play402_app', p.object_name, p.privilege || ' WITH GRANT OPTION')
    else has_table_privilege('play402_app', 'play402_fixed_views_v1.' || p.object_name, p.privilege || ' WITH GRANT OPTION') end as grantable
    from (values ${tuples}) as p(object_type, object_name, privilege)`);
  exactRows(effective.rows, entries.length);
  const checked = new Set<string>();
  for (const row of effective.rows) {
    const key = String(row.object_type) + ':' + String(row.object_name) + ':' + String(row.privilege);
    if (!entries.some(entry => entry.join(':') === key) || checked.has(key) || row.allowed !== required.has(key) || row.grantable !== false) return mismatch();
    checked.add(key);
  }
}
