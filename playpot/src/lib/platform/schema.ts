import { bigint, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

/** Where the indexer stopped, per chain. */
export const platformCursor = pgTable('platform_cursor', {
  chainId: integer('chain_id').primaryKey(),
  blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
  blockHash: text('block_hash').notNull(),
});

/** Range-end blocks with their hashes: the points a reorganisation can roll back to. */
export const platformCheckpoints = pgTable('platform_checkpoints', {
  chainId: integer('chain_id').notNull(),
  blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
  blockHash: text('block_hash').notNull(),
}, table => [primaryKey({ columns: [table.chainId, table.blockNumber] })]);

/** One row per decoded log; (chain, tx, log index) is the idempotency key. */
export const platformEvents = pgTable('platform_events', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  chainId: integer('chain_id').notNull(),
  blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
  blockHash: text('block_hash').notNull(),
  txHash: text('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  address: text('address').notNull(),
  contract: text('contract').notNull(),
  name: text('name').notNull(),
  args: jsonb('args').notNull(),
}, table => [
  uniqueIndex('platform_events_log_idx').on(table.chainId, table.txHash, table.logIndex),
  index('platform_events_chain_block_idx').on(table.chainId, table.blockNumber),
]);

/** The chain's own readings at a range-end block. */
export const platformSnapshots = pgTable('platform_snapshots', {
  chainId: integer('chain_id').notNull(),
  blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
  values: jsonb('values').notNull(),
}, table => [primaryKey({ columns: [table.chainId, table.blockNumber] })]);

/** Leaves published by the reward engine for a root, one per claim bit (a split allocation has one per tranche). */
export const polLeaves = pgTable('pol_leaves', {
  chainId: integer('chain_id').notNull(),
  rootId: bigint('root_id', { mode: 'number' }).notNull(),
  allocationId: integer('allocation_id').notNull(),
  beneficiary: text('beneficiary').notNull(),
  houseId: integer('house_id').notNull(),
  asset: text('asset').notNull(),
  rawAmount: text('raw_amount').notNull(),
  trancheId: integer('tranche_id').notNull(),
  proof: jsonb('proof').notNull(),
  protocolId: integer('protocol_id').notNull(),
  bucket: integer('bucket').notNull(),
}, table => [primaryKey({ columns: [table.chainId, table.rootId, table.trancheId, table.allocationId] })]);

/** Founding-sale eligibility attestations as published by the operator: one row per (root, wallet). */
export const eligibilityAttestations = pgTable('eligibility_attestations', {
  chainId: integer('chain_id').notNull(),
  root: text('root').notNull(),
  rulesHash: text('rules_hash').notNull(),
  subjectId: text('subject_id').notNull(),
  maxSeats: integer('max_seats').notNull(),
  leaf: text('leaf').notNull(),
  proof: jsonb('proof').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.chainId, table.root, table.subjectId] })]);

/** Partner (operating) distribution allocations, keyed the way the distributor's claim bitmap is. */
export const partnerAllocations = pgTable('partner_allocations', {
  chainId: integer('chain_id').notNull(),
  rootId: bigint('root_id', { mode: 'number' }).notNull(),
  trancheId: integer('tranche_id').notNull(),
  allocationId: integer('allocation_id').notNull(),
  beneficiary: text('beneficiary').notNull(),
  houseId: integer('house_id').notNull(),
  asset: text('asset').notNull(),
  amount: text('amount').notNull(),
  proof: jsonb('proof').notNull(),
}, table => [
  primaryKey({ columns: [table.chainId, table.rootId, table.trancheId, table.allocationId] }),
  index('partner_allocations_beneficiary_idx').on(table.chainId, table.beneficiary),
]);

export const platformTables = [platformCursor, platformCheckpoints, platformEvents, platformSnapshots, polLeaves, eligibilityAttestations, partnerAllocations];
