import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { record } from '../../modules/foundation/validation';
import { LocalStorageError } from './errors';

export const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const localDirectory = path.join(projectDirectory, '.local/play402-pg');
export const secretsPath = path.join(localDirectory, 'credentials.json');
export const databaseIdentity = Object.freeze({ schemaVersion: 1 as const, mode: 'local-mock' as const,
  host: '127.0.0.1' as const, port: 55432, database: 'play402_local' as const });
export type LocalDatabaseConfig = Readonly<typeof databaseIdentity & { user: 'play402_app' | 'play402_owner'; password: string }>;

function invalid(): never { throw new LocalStorageError('CONFIG_INVALID', 'Invalid project-local database configuration.'); }

export function parseLocalDatabaseConfig(input: unknown, role: 'app' | 'owner' = 'app'): LocalDatabaseConfig {
  try {
    const data = record(input, ['schemaVersion', 'mode', 'host', 'port', 'database', 'user', 'password'], 'database configuration');
    for (const [key, value] of Object.entries(databaseIdentity)) if (data[key] !== value) invalid();
    if (data.user !== `play402_${role}` || typeof data.password !== 'string' || !/^[a-f0-9]{64}$/.test(data.password)) invalid();
    return Object.freeze({ ...databaseIdentity, user: data.user as LocalDatabaseConfig['user'], password: data.password });
  } catch { return invalid(); }
}

export async function readLocalConfig(role: 'app' | 'owner' = 'app'): Promise<LocalDatabaseConfig> {
  try {
    const dir = await lstat(localDirectory);
    const stat = await lstat(secretsPath);
    if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 ||
        !stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 4096) invalid();
    const saved = record(JSON.parse(await readFile(secretsPath, 'utf8')),
      ['schemaVersion', 'mode', 'host', 'port', 'database', 'appPassword', 'ownerPassword'], 'local credentials');
    const { appPassword, ownerPassword, ...base } = saved;
    return parseLocalDatabaseConfig({ ...base, user: `play402_${role}`, password: role === 'app' ? appPassword : ownerPassword }, role);
  } catch { return invalid(); }
}

export function createLocalPool(input: unknown, role: 'app' | 'owner' = 'app'): Pool {
  const config = parseLocalDatabaseConfig(input, role);
  const pool = new Pool({ host: config.host, port: config.port, database: config.database,
    user: config.user, password: config.password, ssl: false, max: 4,
    connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000, query_timeout: 10000,
    application_name: 'play402-local-mock-v1',
    options: '-c search_path=pg_catalog -c statement_timeout=5000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=5000' });
  // pg discards broken idle clients. Subsequent operations fail explicitly; do not log raw driver errors.
  pool.on('error', () => {});
  return pool;
}
