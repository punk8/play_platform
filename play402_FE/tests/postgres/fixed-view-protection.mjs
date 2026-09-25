import { createHash } from 'node:crypto';

const protectedTables = [
  ['play402_local_v1', 'migrations'], ['play402_local_v1', 'snapshots'],
  ['play402_read_access_v1', 'migrations'], ['play402_read_access_v1', 'access_states'],
];
const schemas = ['play402_local_v1', 'play402_read_access_v1'];
const roles = ['play402_owner', 'play402_app'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Read-only evidence of retained project data and permissions. Never restores or resets anything. */
export async function readFixedViewProtection(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const identity = await client.query('select current_database() as db,current_user as role');
    if (identity.rows.length !== 1 || identity.rows[0].db !== 'play402_local' || identity.rows[0].role !== 'play402_owner') {
      throw Error('Wrong protection target.');
    }
    const tables = [];
    for (const [schema, table] of protectedTables) {
      const result = await client.query(`select to_jsonb(t)::text as row from "${schema}"."${table}" t`);
      const rows = result.rows.map(value => value.row).sort();
      tables.push({ schema, table, count: rows.length, sha256: hash(rows) });
    }
    const acl = await client.query(
      "select 'schema' as kind,n.nspname as schema,n.nspname as name,n.nspowner::regrole::text as owner,n.nspacl::text as acl from pg_catalog.pg_namespace n where n.nspname=any($1) union all select 'table',n.nspname,c.relname,c.relowner::regrole::text,c.relacl::text from pg_catalog.pg_namespace n join pg_catalog.pg_class c on c.relnamespace=n.oid where n.nspname=any($1) and c.relkind in ('r','p') order by 1,2,3",
      [schemas],
    );
    const roleState = await client.query(
      'select oid,rolname,rolsuper,rolcreatedb,rolcreaterole,rolcanlogin,rolinherit,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil,rolconfig from pg_catalog.pg_roles where rolname=any($1) order by rolname', [roles],
    );
    const memberships = await client.query(
      'select to_jsonb(m)::text as row from pg_catalog.pg_auth_members m where m.roleid in (select oid from pg_catalog.pg_roles where rolname=any($1)) or m.member in (select oid from pg_catalog.pg_roles where rolname=any($1)) order by 1', [roles],
    );
    const columns = await client.query(
      "select n.nspname,c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,a.attnum,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod) as type,a.attnotnull,a.attidentity,a.attgenerated,a.attacl::text,pg_catalog.pg_get_expr(d.adbin,d.adrelid) as default_value from pg_catalog.pg_namespace n join pg_catalog.pg_class c on c.relnamespace=n.oid join pg_catalog.pg_attribute a on a.attrelid=c.oid left join pg_catalog.pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum where n.nspname=any($1) and c.relkind in ('r','p') and a.attnum>0 and not a.attisdropped order by 1,2,a.attnum", [schemas],
    );
    const constraints = await client.query(
      'select n.nspname,c.relname,k.conname,pg_catalog.pg_get_constraintdef(k.oid,true) as definition from pg_catalog.pg_namespace n join pg_catalog.pg_class c on c.relnamespace=n.oid join pg_catalog.pg_constraint k on k.conrelid=c.oid where n.nspname=any($1) order by 1,2,3', [schemas],
    );
    const indexes = await client.query('select schemaname,tablename,indexname,indexdef from pg_catalog.pg_indexes where schemaname=any($1) order by 1,2,3', [schemas]);
    const present = await client.query("select exists(select 1 from pg_catalog.pg_namespace where nspname='play402_fixed_views_v1') as present");
    await client.query('COMMIT');
    return { schemaVersion: 1, tables, aclSha256: hash(acl.rows), rolesSha256: hash(roleState.rows),
      membershipSha256: hash(memberships.rows), structureSha256: hash({ columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows }),
      newSchemaExists: present.rows[0].present };
  } catch {
    if (client) await client.query('ROLLBACK').catch(() => {});
    throw Error('Retained project protection evidence could not be read.');
  } finally { client?.release(); }
}
