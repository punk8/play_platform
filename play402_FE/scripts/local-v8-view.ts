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
import { LocalReadService } from '../src/server/local-view/service';
import { LocalPurchaseService } from '../src/server/local-purchase/service';
import { trustedLocalUpgrade } from '../src/server/local-view/http';
import { createLocalV8Server } from '../src/server/local-v8/http';

async function main() {
  const [scenarioId, rawPort, readAccountList, purchaseAccountList, rawPageSize] = process.argv.slice(2);
  if (process.argv.length !== 7 || !/^[1-9][0-9]*$/.test(rawPort ?? '') || !/^[1-9][0-9]*$/.test(rawPageSize ?? '')) throw Error('Explicit launch arguments required.');
  const port = Number(rawPort), pageSize = Number(rawPageSize);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error('Invalid local port.');
  const scope = parseScenarioScope({ mode: 'local-mock', schemaVersion: 1, environmentId: 'local-participation', scenarioId: identifier(scenarioId, 'scenarioId'), scenarioRevision: 0 });
  const readAccounts = readAccountList.split(',').map(id => virtualAccount(scope, id));
  const purchaseAccounts = purchaseAccountList.split(',').map(id => virtualAccount(scope, id));
  const pool = createLocalPool(await readLocalConfig()), store = new PgScenarioStore(pool);
  let app: ReturnType<typeof next> | undefined, server: ReturnType<typeof createLocalV8Server> | undefined;
  let read: LocalReadService | undefined, purchase: LocalPurchaseService | undefined;
  const sockets = new Set<Socket>();
  try {
    const writer = new PersistentParticipationRuntime(store), reader = new PersistentParticipationReadRuntime(store);
    // Startup only inspects an existing scenario; no initialize, sync, buy, reset or repair.
    const source = await writer.inspect(scope);
    if ([...readAccounts, ...purchaseAccounts].some(account => !source.balances.some(row => row.account.accountId === account.accountId))) throw Error('Unregistered account.');
    const readCode = randomBytes(32).toString('hex');
    let purchaseCode: string;
    do { purchaseCode = randomBytes(32).toString('hex'); } while (purchaseCode === readCode);
    const common = { scope, round: source.vault.round, asset: source.vault.asset, pageSize };
    read = new LocalReadService(reader, { ...common, accounts: readAccounts }, readCode);
    purchase = new LocalPurchaseService(writer, reader, { capability: 'simulate-purchase', binding: { ...common, accounts: purchaseAccounts } }, purchaseCode);
    app = next({ dir: projectDirectory, dev: true, webpack: true, hostname: '127.0.0.1', port });
    await app.prepare();
    server = createLocalV8Server(read, purchase, port, app.getRequestHandler());
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.on('upgrade', (req, socket, head) => {
      if (!trustedLocalUpgrade(req, port)) { socket.destroy(); return; }
      void app!.getUpgradeHandler()(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(port, '127.0.0.1', resolve); });
    const localRoot = path.join(projectDirectory, '.local');
    await mkdir(localRoot, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(localRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) throw Error('Unsafe runtime directory.');
    const directory = await mkdtemp(path.join(localRoot, 'v8-view-')), launchFile = path.join(directory, 'connection.json');
    const origin = 'http://127.0.0.1:' + port;
    await writeFile(launchFile, JSON.stringify({ url: origin + '/local-v8',
      read: { url: origin + '/local-sim', accessCode: readCode }, purchase: { url: origin + '/local-buy', accessCode: purchaseCode } }) + '\n', { mode: 0o600, flag: 'wx' });
    process.stdout.write('Local V8: ' + origin + '/local-v8\nConnection file: ' + launchFile + '\nSeparate read and purchase authorization. No automatic initialization or sync.\n');
    let closing = false;
    const shutdown = () => {
      if (closing) return; closing = true; read!.close(); purchase!.close(); server!.close();
      sockets.forEach(socket => socket.destroy());
      void Promise.all([app!.close(), pool.end()]).then(() => process.exit(0), () => process.exit(1));
    };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  } catch (error) {
    read?.close(); purchase?.close(); server?.close(); sockets.forEach(socket => socket.destroy());
    await app?.close(); await pool.end(); throw error;
  }
}
main().catch(() => { process.stderr.write('Local V8 failed to start. Check explicit scenario, accounts, port and existing database. No automatic initialization, reset or sync was performed.\n'); process.exitCode = 1; });
