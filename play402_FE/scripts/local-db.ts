import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, lstat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { databaseIdentity, localDirectory, projectDirectory, secretsPath, readLocalConfig, createLocalPool } from '../src/server/local-pg/config';
import { migrateLocalDatabase } from '../src/server/local-pg/migrate';

const profile = 'play402-local-pg';
const context = 'colima-play402-local-pg';
const composeFile = `${projectDirectory}/infra/local-pg/compose.yaml`;
function run(binary: string, args: string[], env = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: '/tmp', env, stdio: ['ignore', 'ignore', 'ignore'] });
    child.once('error', () => reject(new Error('Local environment command failed.')));
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Local environment command failed.')));
  });
}
async function credentials(): Promise<void> {
  await mkdir(localDirectory, { recursive: true, mode: 0o700 });
  const dir = await lstat(localDirectory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0) throw new Error('Unsafe credentials directory.');
  try {
    await writeFile(secretsPath, JSON.stringify({ ...databaseIdentity,
      appPassword: randomBytes(32).toString('hex'), ownerPassword: randomBytes(32).toString('hex') }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await readLocalConfig('app');
  await readLocalConfig('owner');
}
async function compose(args: string[]): Promise<void> {
  const endpoint = await promisify(execFile)('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}'],
    { timeout: 5000, maxBuffer: 4096 });
  if (endpoint.stdout.trim() !== `unix://${homedir()}/.colima/${profile}/docker.sock`) throw new Error('Refusing a different Docker endpoint.');
  const owner = await readLocalConfig('owner');
  await run('docker', ['--context', context, 'compose', '--project-name', profile, '--file', composeFile, ...args],
    { ...process.env, PLAY402_LOCAL_OWNER_PASSWORD: owner.password });
}

async function migrate() {
  const app = await readLocalConfig();
  const pool = createLocalPool(await readLocalConfig('owner'), 'owner');
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('select pg_advisory_xact_lock(402, 6)');
      // Role DDL cannot bind a password parameter. Restrict logging for this owner-only
      // transaction as well as validating the generated password and suppressing raw errors.
      await client.query("SET LOCAL log_statement = 'none'");
      await client.query("SET LOCAL log_min_error_statement = 'panic'");
      const existing = await client.query("select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls from pg_roles where rolname = 'play402_app'");
      if (!existing.rowCount) {
        // Password is generated locally and restricted to hex; never echo SQL or driver errors.
        await client.query(`CREATE ROLE play402_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${app.password}'`);
      } else if (Object.values(existing.rows[0]).some(Boolean)) throw new Error('Unexpected application role privileges.');
      await client.query('REVOKE ALL ON DATABASE play402_local FROM PUBLIC');
      await client.query('GRANT CONNECT ON DATABASE play402_local TO play402_app');
      await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
    return await migrateLocalDatabase(pool);
  } finally { await pool.end(); }
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Expected one local database command.');
  const command = process.argv[2];
  if (command === 'up') {
    await credentials();
    process.stdout.write('Starting the dedicated local database environment.\n');
    await run('colima', ['start', profile, '--activate=false', '--cpus', '2', '--memory', '2', '--disk', '12', '--mount', 'none', '--ssh-config=false', '--template=false']);
    await compose(['up', '-d', '--wait', '--wait-timeout', '60']);
    const result = await migrate();
    const pool = createLocalPool(await readLocalConfig());
    try { await pool.query('select 1 from play402_local_v1.migrations where version = 1'); }
    finally { await pool.end(); }
    process.stdout.write(JSON.stringify({ status: 'ready', mode: 'local-mock', host: '127.0.0.1', port: 55432, migration: result }) + '\n');
  } else if (command === 'migrate') {
    process.stdout.write(JSON.stringify(await migrate()) + '\n');
  } else if (command === 'status') {
    const pool = createLocalPool(await readLocalConfig());
    try {
      const result = await pool.query('select current_database() as database, current_user as role, version() as version');
      process.stdout.write(JSON.stringify({ status: 'ready', ...result.rows[0] }) + '\n');
    } finally { await pool.end(); }
  } else if (command === 'stop') {
    await compose(['stop', '--timeout', '10']);
    await run('colima', ['stop', profile]);
    process.stdout.write('Dedicated local database stopped; data volume and credentials retained.\n');
  } else if (command === 'restart-db') {
    await compose(['restart', '--timeout', '10', 'postgres']);
    await compose(['up', '-d', '--wait', '--wait-timeout', '60']);
    process.stdout.write('Dedicated local database restarted; data volume retained.\n');
  } else throw new Error('Unknown local database command.');
}

main().catch(() => {
  process.stderr.write('Local database command failed. Check the dedicated runtime, port and protected credentials; no data was deleted.\n');
  process.exitCode = 1;
});
