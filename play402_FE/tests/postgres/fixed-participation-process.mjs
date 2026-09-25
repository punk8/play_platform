import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgFixedViewStore } from '../../src/server/fixed-participation-pg/index.ts';
import { FixedParticipationViewService } from '../../src/server/fixed-participation-view/index.ts';

// Test-only child. It has no source collector, parent store instance, route or financial runtime.
let pool, service;
try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input, 'utf8') > 131072) throw Error('Test input is too large.');
  }
  const data = JSON.parse(input);
  if (data === null || typeof data !== 'object' || !['observe', 'read'].includes(data.operation)) {
    throw Error('Invalid child operation.');
  }
  pool = createLocalPool(await readLocalConfig());
  service = new FixedParticipationViewService(new PgFixedViewStore(pool, data.config), data.config);
  const result = data.operation === 'observe'
    ? await service.observe(data.credential, data.handle)
    : await service.read(data.credential, data.handle, data.pageIndex);
  if ('credential' in result || 'config' in result || 'encoded' in result) throw Error('Invalid child reply.');
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stderr.write('Local fixed participation view child failed.');
  process.exitCode = 1;
} finally { service?.close(); await pool?.end(); }
