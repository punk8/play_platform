import { bigint, jsonb, pgSchema, primaryKey, text } from 'drizzle-orm/pg-core';
import type { StoredSnapshot } from '../../adapters/mock/snapshot-store';

const local = pgSchema('play402_local_v1');
export const snapshots = local.table('snapshots', {
  scopeKey: text('scope_key').notNull(), namespace: text('namespace').notNull(), recordId: text('record_id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  snapshot: jsonb('snapshot').$type<StoredSnapshot>().notNull(),
}, (table) => [primaryKey({ columns: [table.scopeKey, table.namespace, table.recordId] })]);
