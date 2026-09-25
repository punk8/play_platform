import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate, schemaStatus, SCHEMA_FILES } from '../../src/lib/migrate.ts';

/**
 * The migration runner against a **real** database. Skipped, with a reason, when `DATABASE_URL` is not set.
 */
const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set, so there is no database to test against';
const SQL_DIR = fileURLToPath(new URL('../../sql', import.meta.url));
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
after(async () => { await pool?.end(); });

test('MG01 applying creates every table and records every file; applying again changes nothing', { skip }, async () => {
  await pool.query('drop table if exists public.playpot_schema_files');
  const applied = await migrate(pool, SQL_DIR);
  assert.deepEqual(applied.map(s => [s.name, s.state]), SCHEMA_FILES.map(name => [name, 'current']));
  const { rows } = await pool.query(`select table_name from information_schema.tables where table_schema = 'public'`);
  const tables = new Set(rows.map(r => r.table_name));
  for (const table of ['early_tickets', 'platform_cursor', 'platform_events', 'pol_leaves', 'eligibility_attestations', 'partner_allocations', 'playpot_schema_files']) {
    assert.ok(tables.has(table), `${table} exists`);
  }
  const first = (await pool.query('select name, applied_at from public.playpot_schema_files order by name')).rows;
  await migrate(pool, SQL_DIR);
  const second = (await pool.query('select name, applied_at from public.playpot_schema_files order by name')).rows;
  assert.deepEqual(second, first, 'a current file is not applied again');
});

test('MG03 a leaves table from before the tranche split is re-keyed by tranche, and keeps its rows', { skip }, async () => {
  await migrate(pool, SQL_DIR);
  // The table exactly as the earlier schema created it, checks included: one row per (chain, root, allocation).
  await pool.query('drop table public.pol_leaves');
  await pool.query(`create table public.pol_leaves (
    chain_id integer not null, root_id bigint not null, allocation_id integer not null,
    beneficiary text not null check (beneficiary = lower(beneficiary) and beneficiary ~ '^0x[0-9a-f]{40}$'),
    house_id integer not null, asset text not null, raw_amount text not null check (raw_amount ~ '^(0|[1-9][0-9]*)$'),
    tranche_id integer not null, proof jsonb not null, protocol_id integer not null, bucket integer not null,
    primary key (chain_id, root_id, allocation_id))`);
  const row = (tranche, amount) => pool.query(
    `insert into public.pol_leaves values (7, 1, 3, '0x${'a1'.repeat(20)}', 0, '0x${'07'.repeat(20)}', $1, $2, '[]', 1, 0)`, [amount, tranche]);
  await row(0, '500');
  await assert.rejects(row(1, '250'), /duplicate key/, 'under the old key a second tranche of the allocation cannot exist');
  await pool.query(`update public.playpot_schema_files set sha256 = repeat('0', 64) where name = 'platform_ledger'`);
  await migrate(pool, SQL_DIR);
  const key = await pool.query(`select a.attname from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.pol_leaves'::regclass and c.contype = 'p' order by array_position(c.conkey, a.attnum)`);
  assert.deepEqual(key.rows.map(r => r.attname), ['chain_id', 'root_id', 'tranche_id', 'allocation_id']);
  await row(1, '250');
  const rows = (await pool.query('select tranche_id, raw_amount from public.pol_leaves where chain_id = 7 order by tranche_id')).rows;
  assert.deepEqual(rows.map(r => [r.tranche_id, r.raw_amount]), [[0, '500'], [1, '250']], 'the old row stayed, and the new tranche sits beside it');
  // Applying again leaves the new key as it is, and the checks came through the swap.
  await pool.query(`update public.playpot_schema_files set sha256 = repeat('0', 64) where name = 'platform_ledger'`);
  await migrate(pool, SQL_DIR);
  await assert.rejects(row(2, '-1'), /check constraint/, 'the amount check is still there');
  await pool.query('delete from public.pol_leaves where chain_id = 7');
});

test('MG02 a file whose recorded version differs is reported outdated, and applying brings it current', { skip }, async () => {
  await migrate(pool, SQL_DIR);
  await pool.query(`update public.playpot_schema_files set sha256 = repeat('0', 64) where name = 'platform_ledger'`);
  const status = await schemaStatus(pool, SQL_DIR);
  assert.equal(status.find(s => s.name === 'platform_ledger').state, 'outdated');
  assert.equal(status.find(s => s.name === 'early_tickets').state, 'current');
  const after = await migrate(pool, SQL_DIR);
  assert.ok(after.every(s => s.state === 'current'));
});
