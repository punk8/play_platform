import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';

/**
 * The site's schema, applied to a database and recorded there.
 *
 * Each file is idempotent (`create … if not exists`, grants revoked only from roles that exist), so applying one twice
 * changes nothing. What this adds is the record: a table saying which version of each file a database has had
 * applied, by its sha256, so a deploy can tell a database that is behind from one that is current without guessing
 * from whichever tables it happens to have.
 */
export const SCHEMA_FILES = Object.freeze(['platform_ledger'] as const);
export type SchemaFile = (typeof SCHEMA_FILES)[number];

export type FileState = Readonly<{ name: SchemaFile; sha256: string; applied: string | null; state: 'current' | 'outdated' | 'missing' }>;

const RECORD = `
create table if not exists public.playpot_schema_files (
  name text primary key,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz not null default now()
);
alter table public.playpot_schema_files enable row level security;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on table public.playpot_schema_files from %I', role_name);
    end if;
  end loop;
end $$;
`;

export function schemaSql(name: SchemaFile, sqlDir: string): string {
  return readFileSync(`${sqlDir}/${name}.sql`, 'utf8');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Where each schema file stands on this database. Changes nothing except creating the record table if absent. */
export async function schemaStatus(pool: Pool, sqlDir: string): Promise<readonly FileState[]> {
  await pool.query(RECORD);
  const { rows } = await pool.query<{ name: string; sha256: string }>('select name, sha256 from public.playpot_schema_files');
  const applied = new Map(rows.map(row => [row.name, row.sha256]));
  return SCHEMA_FILES.map(name => {
    const hash = sha256(schemaSql(name, sqlDir));
    const recorded = applied.get(name) ?? null;
    return { name, sha256: hash, applied: recorded, state: recorded === null ? 'missing' : recorded === hash ? 'current' : 'outdated' };
  });
}

/**
 * Applies every file that is missing or outdated, each in its own transaction with its record, and returns what it
 * did. A file that fails rolls back alone and stops the run, so the record never claims a file that did not apply.
 */
export async function migrate(pool: Pool, sqlDir: string): Promise<readonly FileState[]> {
  const before = await schemaStatus(pool, sqlDir);
  for (const file of before) {
    if (file.state === 'current') continue;
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(schemaSql(file.name, sqlDir));
      await client.query(
        'insert into public.playpot_schema_files (name, sha256) values ($1, $2) on conflict (name) do update set sha256 = excluded.sha256, applied_at = now()',
        [file.name, file.sha256],
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw new Error(`${file.name}.sql did not apply: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      client.release();
    }
  }
  return schemaStatus(pool, sqlDir);
}
