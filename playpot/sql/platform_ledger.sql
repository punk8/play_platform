-- Platform ledger tables (K1-6). Reached only through the server-side connection string, like early_tickets.

create table if not exists public.platform_cursor (
  chain_id integer primary key,
  block_number bigint not null,
  block_hash text not null check (block_hash = lower(block_hash) and block_hash ~ '^0x[0-9a-f]{64}$')
);
alter table public.platform_cursor enable row level security;

create table if not exists public.platform_checkpoints (
  chain_id integer not null,
  block_number bigint not null,
  block_hash text not null check (block_hash = lower(block_hash) and block_hash ~ '^0x[0-9a-f]{64}$'),
  primary key (chain_id, block_number)
);
alter table public.platform_checkpoints enable row level security;

create table if not exists public.platform_events (
  id integer generated always as identity primary key,
  chain_id integer not null,
  block_number bigint not null,
  block_hash text not null,
  tx_hash text not null,
  log_index integer not null,
  address text not null check (address = lower(address) and address ~ '^0x[0-9a-f]{40}$'),
  contract text not null,
  name text not null,
  args jsonb not null,
  unique (chain_id, tx_hash, log_index)
);
create index if not exists platform_events_chain_block_idx on public.platform_events (chain_id, block_number);
alter table public.platform_events enable row level security;

create table if not exists public.platform_snapshots (
  chain_id integer not null,
  block_number bigint not null,
  values jsonb not null,
  primary key (chain_id, block_number)
);
alter table public.platform_snapshots enable row level security;

create table if not exists public.pol_leaves (
  chain_id integer not null,
  root_id bigint not null,
  allocation_id integer not null,
  beneficiary text not null check (beneficiary = lower(beneficiary) and beneficiary ~ '^0x[0-9a-f]{40}$'),
  house_id integer not null,
  asset text not null,
  raw_amount text not null check (raw_amount ~ '^(0|[1-9][0-9]*)$'),
  tranche_id integer not null,
  proof jsonb not null,
  protocol_id integer not null,
  bucket integer not null,
  primary key (chain_id, root_id, tranche_id, allocation_id)
);
-- One row per claim bit, keyed the way the distributor's bitmap is: a pol-engine-v2 allocation split into tranches
-- is one leaf per tranche under the same allocation id. A table created before the split keeps its old key under
-- `create table if not exists`, and two tranches of one allocation would overwrite each other; this replaces it.
do $$
begin
  if not exists (
    select 1 from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.pol_leaves'::regclass and c.contype = 'p' and a.attname = 'tranche_id'
  ) then
    alter table public.pol_leaves drop constraint pol_leaves_pkey;
    alter table public.pol_leaves add constraint pol_leaves_pkey primary key (chain_id, root_id, tranche_id, allocation_id);
  end if;
end $$;
create index if not exists pol_leaves_beneficiary_idx on public.pol_leaves (chain_id, beneficiary);
alter table public.pol_leaves enable row level security;

create table if not exists public.eligibility_attestations (
  chain_id integer not null,
  root text not null check (root = lower(root) and root ~ '^0x[0-9a-f]{64}$'),
  rules_hash text not null check (rules_hash = lower(rules_hash) and rules_hash ~ '^0x[0-9a-f]{64}$'),
  subject_id text not null check (subject_id = lower(subject_id) and subject_id ~ '^0x[0-9a-f]{40}$'),
  max_seats integer not null check (max_seats > 0),
  leaf text not null check (leaf = lower(leaf) and leaf ~ '^0x[0-9a-f]{64}$'),
  proof jsonb not null,
  published_at timestamptz not null default now(),
  primary key (chain_id, root, subject_id)
);
create index if not exists eligibility_attestations_published_idx on public.eligibility_attestations (chain_id, published_at);
alter table public.eligibility_attestations enable row level security;

create table if not exists public.partner_allocations (
  chain_id integer not null,
  root_id bigint not null check (root_id > 0),
  tranche_id integer not null check (tranche_id >= 0),
  allocation_id integer not null check (allocation_id >= 0),
  beneficiary text not null check (beneficiary = lower(beneficiary) and beneficiary ~ '^0x[0-9a-f]{40}$'),
  house_id integer not null,
  asset text not null check (asset = lower(asset) and asset ~ '^0x[0-9a-f]{40}$'),
  amount text not null check (amount ~ '^(0|[1-9][0-9]*)$'),
  proof jsonb not null,
  primary key (chain_id, root_id, tranche_id, allocation_id)
);
create index if not exists partner_allocations_beneficiary_idx on public.partner_allocations (chain_id, beneficiary);
alter table public.partner_allocations enable row level security;

-- The PostgREST roles exist on Supabase and nowhere else. Revoking from a role that does not exist aborts the
-- whole file, which meant this schema could only ever be applied to Supabase -- and so could never be applied
-- to a test database and checked. Revoking per role, when the role is there, keeps the guarantee exactly where
-- it matters and lets the same file run anywhere.
do $$
declare
  role_name text;
  table_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = role_name) then
      continue;
    end if;
    foreach table_name in array array['platform_cursor', 'platform_checkpoints', 'platform_events', 'platform_snapshots', 'pol_leaves', 'eligibility_attestations', 'partner_allocations'] loop
      execute format('revoke all on table public.%I from %I', table_name, role_name);
    end loop;
  end loop;
end $$;
