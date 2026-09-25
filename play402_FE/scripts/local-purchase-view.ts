import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import next from 'next';
import type { Socket } from 'node:net';
import { createLocalPool, readLocalConfig, projectDirectory } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';
import { PersistentParticipationReadRuntime } from '../src/server/local-pg/participation-read-runtime';
import { parseScenarioScope } from '../src/modules/foundation/context';
import { virtualAccount } from '../src/modules/foundation/references';
import { identifier } from '../src/modules/foundation/validation';
import { LocalPurchaseService } from '../src/server/local-purchase/service';
import { createLocalPurchaseServer, trustedLocalUpgrade } from '../src/server/local-purchase/http';

async function main() {
  const [scenarioId, rawPort, accountList, rawPageSize] = process.argv.slice(2);
  if (process.argv.length !== 6 || !/^[1-9][0-9]*$/.test(rawPort ?? '') || !/^[1-9][0-9]*$/.test(rawPageSize ?? '')) throw new Error('Explicit arguments required.');
  const port = Number(rawPort), pageSize = Number(rawPageSize);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local port.');
  const scope = parseScenarioScope({ mode: 'local-mock', schemaVersion: 1, environmentId: 'local-participation', scenarioId: identifier(scenarioId, 'scenarioId'), scenarioRevision: 0 });
  const accounts = accountList.split(',').map(id => virtualAccount(scope, id));
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  let app: ReturnType<typeof next> | undefined;
  let server: ReturnType<typeof createLocalPurchaseServer> | undefined, service: LocalPurchaseService | undefined;
  const sockets = new Set<Socket>();
  try {
    // Validate existing source only. Never initialize, sync, buy or repair during startup.
    const source = await new PersistentParticipationRuntime(store).inspect(scope);
    if (accounts.some(account => !source.balances.some(row => row.account.accountId === account.accountId))) throw new Error('Account is not registered.');
    const code = randomBytes(32).toString('hex');
    service = new LocalPurchaseService(new PersistentParticipationRuntime(store), new PersistentParticipationReadRuntime(store),
      { capability: 'simulate-purchase', binding: { scope, accounts, round: source.vault.round, asset: source.vault.asset, pageSize } }, code);
    app = next({ dir: projectDirectory, dev: true, webpack: true, hostname: '127.0.0.1', port });
    await app.prepare();
    server = createLocalPurchaseServer(service, port, app.getRequestHandler());
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.on('upgrade', (req, socket, head) => {
      if (!trustedLocalUpgrade(req, port)) { socket.destroy(); return; }
      void app!.getUpgradeHandler()(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(port, '127.0.0.1', resolve); });
    const localRoot = path.join(projectDirectory, '.local');
    await mkdir(localRoot, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(localRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) throw new Error('Unsafe local runtime directory.');
    const directory = await mkdtemp(path.join(localRoot, 'purchase-view-'));
    const launchFile = path.join(directory, 'connection.json');
    await writeFile(launchFile, JSON.stringify({ url: 'http://127.0.0.1:' + port + '/local-buy', accessCode: code }) + '\n', { mode: 0o600, flag: 'wx' });
    process.stdout.write('Local: http://127.0.0.1:' + port + '/local-buy\nConnection file: ' + launchFile + '\nExplicit local purchase permission. No automatic initialization or sync.\n');
    let closing = false;
    const shutdown = () => {
      if (closing) return; closing = true; service!.close();
      server!.close(); sockets.forEach(socket => socket.destroy());
      void Promise.all([app!.close(), pool.end()]).then(() => process.exit(0), () => process.exit(1));
    };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  } catch (error) {
    service?.close(); server?.close(); sockets.forEach(socket => socket.destroy());
    await app?.close(); await pool.end(); throw error;
  }
}
main().catch(() => { process.stderr.write('Local purchase view failed to start. Check the explicit scenario, accounts, port and existing local database. No records were initialized or changed.\n'); process.exitCode = 1; });
