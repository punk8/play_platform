import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../src/lib/platform/file-store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'platform-file-store-'));
const file = path.join(dir, 'nested', 'ledger.json');
const event = { blockNumber: 7, blockHash: '0x07', txHash: '0xaa', logIndex: 0, address: '0x1', contract: 'RevenueCollector', name: 'RevenueContributed', args: { protocolId: '1', amount: '5' } };
const leaf = { rootId: 1, allocationId: 2, beneficiary: '0x2', houseId: '1', asset: '0x3', rawAmount: '9', trancheId: 0, proof: ['0x01'] };

test.after(() => rmSync(dir, { recursive: true, force: true }));

test('FS01 every write lands in the file and a new store on the same file reads it back', async () => {
  const store = createFileStore(file, 31337);
  assert.equal(await store.readCursor(), null);
  assert.equal(await store.appendEvents([event, event]), 1);
  await store.addCheckpoint({ chainId: 31337, blockNumber: 7, blockHash: '0x07' });
  await store.appendSnapshot({ blockNumber: 7, blockHash: '0x07', values: { vault: '1' } });
  await store.putLeaves([leaf]);
  await store.writeCursor({ chainId: 31337, blockNumber: 7, blockHash: '0x07' });
  assert.ok(existsSync(file) && !existsSync(`${file}.${process.pid}.tmp`), 'written atomically, no temp file left');
  const again = createFileStore(file, 31337);
  assert.deepEqual(await again.readCursor(), { chainId: 31337, blockNumber: 7, blockHash: '0x07' });
  assert.deepEqual(await again.listEvents(), [event]);
  assert.equal((await again.listCheckpoints()).length, 1);
  assert.deepEqual((await again.listSnapshots())[0].values, { vault: '1' });
  assert.deepEqual(await again.listLeaves(), [leaf]);
  await again.rollbackAbove(6);
  const third = createFileStore(file, 31337);
  assert.deepEqual(await third.listEvents(), []);
  assert.deepEqual(await third.listSnapshots(), []);
  assert.deepEqual(await third.listLeaves(), [leaf], 'leaves are not rolled back, as in the memory store');
});

test('FS02 a file written for another chain id is ignored, not merged', async () => {
  const other = createFileStore(file, 46630);
  assert.equal(await other.readCursor(), null);
  assert.deepEqual(await other.listLeaves(), []);
  await other.appendEvents([event]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).chainId, 46630, 'the file now belongs to the writer');
});

test('FS03 the ledger loader prefers the file store when PLATFORM_LEDGER_FILE is set', async () => {
  process.env.PLATFORM_LEDGER_FILE = file;
  process.env.DATABASE_URL = 'postgresql://unused';
  const { resolveStore } = await import('../src/lib/platform/ledger.ts');
  const store = resolveStore(46630);
  assert.deepEqual(await store.listEvents(), [event]);
  delete process.env.PLATFORM_LEDGER_FILE;
  delete process.env.DATABASE_URL;
  assert.equal(resolveStore(46630), null);
});
