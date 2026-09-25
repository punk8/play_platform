import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getTableName } from 'drizzle-orm';
import { platformTables } from '../src/lib/platform/schema.ts';

const sql = readFileSync(fileURLToPath(new URL('../sql/platform_ledger.sql', import.meta.url)), 'utf8');

test('PS01 the migration creates every table the schema declares, with the idempotency key and no public access', () => {
  const names = platformTables.map(table => getTableName(table));
  assert.deepEqual(names.sort(), ['eligibility_attestations', 'partner_allocations', 'platform_checkpoints', 'platform_cursor', 'platform_events', 'platform_snapshots', 'pol_leaves']);
  for (const name of names) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${name} \\(`), name);
    assert.match(sql, new RegExp(`alter table public\\.${name} enable row level security;`), `${name} rls`);
    // The revoke is per role and conditional, because revoking from a role that does not exist aborts the
    // whole file - which is why this schema could only ever be applied to Supabase, and so could never be
    // applied to a test database and checked. Every table must still be in the list that gets revoked.
    assert.match(sql, new RegExp(`'${name}'`), `${name} is in the revoke list`);
  }
  assert.match(sql, /foreach role_name in array array\['anon', 'authenticated'\]/, 'both PostgREST roles');
  assert.match(sql, /if not exists \(select 1 from pg_roles where rolname = role_name\)/, 'only when the role is there');
  assert.match(sql, /revoke all on table public\.%I from %I/, 'and it is a revoke of everything');
  assert.match(sql, /unique \(chain_id, tx_hash, log_index\)/, 'one row per log');
  // Both claim tables are keyed the way the distributors' bitmaps are: a split allocation is a leaf per tranche.
  assert.match(sql, /create table if not exists public\.pol_leaves \([^;]*primary key \(chain_id, root_id, tranche_id, allocation_id\)\s*\);/, 'one row per reward claim bit');
  assert.match(sql, /create table if not exists public\.partner_allocations \([^;]*primary key \(chain_id, root_id, tranche_id, allocation_id\)/, 'one row per partner claim bit');
  // A table created under the old key is brought to the new one, and only when it lacks the tranche.
  assert.match(sql, /c\.contype = 'p' and a\.attname = 'tranche_id'/);
  assert.match(sql, /add constraint pol_leaves_pkey primary key \(chain_id, root_id, tranche_id, allocation_id\)/);
  assert.match(sql, /primary key \(chain_id, root, subject_id\)/, 'one attestation per wallet per eligibility root');
  assert.match(sql, /platform_events_chain_block_idx/);
  assert.match(sql, /check \(address = lower\(address\)/);
});

test('PS02 the migration is ASCII English and has no data-changing statements', () => {
  assert.match(sql, /^[\x09\x0a\x0d\x20-\x7e]+$/);
  // The one `drop` is the key swap of a table created before the tranche split: it replaces a constraint with a
  // wider one on the same rows, so every existing row stays and stays unique. Nothing else drops anything.
  const swap = 'alter table public.pol_leaves drop constraint pol_leaves_pkey;';
  assert.equal(sql.split(swap).length, 2, 'the key swap is there once');
  assert.doesNotMatch(sql.replace(swap, ''), /\b(insert|update|delete|drop)\b/i);
});
