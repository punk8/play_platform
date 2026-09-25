import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './platform/schema';
import { SUPABASE_ROOT_CA } from './supabase-ca';

type Db = NodePgDatabase<typeof schema>;
const globalRef = globalThis as typeof globalThis & { __playpotDb?: Db; __playpotPool?: Pool };

/** Lazily creates one pooled connection per server instance. Throws when DATABASE_URL is missing so callers can degrade explicitly. */
export function db(): Db {
  if (globalRef.__playpotDb) return globalRef.__playpotDb;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not configured');
  const local = /localhost|127\.0\.0\.1/.test(connectionString);
  // Serverless: keep the pool tiny; Supabase's transaction pooler multiplexes behind it.
  const pool = new Pool({ connectionString, max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000, ssl: local ? undefined : { ca: SUPABASE_ROOT_CA, rejectUnauthorized: true } });
  globalRef.__playpotPool = pool;
  globalRef.__playpotDb = drizzle(pool, { schema });
  return globalRef.__playpotDb;
}

export function hasDatabase() {
  return Boolean(process.env.DATABASE_URL);
}
