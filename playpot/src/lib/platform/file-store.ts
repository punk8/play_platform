import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createMemoryStore, type Checkpoint, type Cursor, type IndexedEvent, type PlatformStore, type Snapshot, type StoredLeaf } from './indexer';

type FileState = Readonly<{ chainId: number; cursor: Cursor | null; checkpoints: readonly Checkpoint[]; events: readonly IndexedEvent[]; snapshots: readonly Snapshot[]; leaves: readonly StoredLeaf[] }>;

/**
 * A JSON-file store for local development only: the pages read the ledger a local indexer wrote from a
 * loopback chain, without a database. Production keeps the Postgres store. Every write rewrites the whole
 * file atomically (temp file + rename); a file for another chain id is ignored, never merged.
 */
export function createFileStore(path: string, chainId: number): PlatformStore {
  const memory = createMemoryStore();
  const ready = load();

  async function load(): Promise<void> {
    let state: FileState;
    try {
      state = JSON.parse(readFileSync(path, 'utf8')) as FileState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (state.chainId !== chainId) return;
    await memory.writeCursor(state.cursor ?? null);
    for (const checkpoint of state.checkpoints ?? []) await memory.addCheckpoint(checkpoint);
    await memory.appendEvents(state.events ?? []);
    for (const snapshot of state.snapshots ?? []) await memory.appendSnapshot(snapshot);
    await memory.putLeaves(state.leaves ?? []);
  }

  async function persist(): Promise<void> {
    const [cursor, checkpoints, events, snapshots, leaves] = await Promise.all([
      memory.readCursor(), memory.listCheckpoints(), memory.listEvents(), memory.listSnapshots(), memory.listLeaves(),
    ]);
    const state: FileState = { chainId, cursor, checkpoints, events, snapshots, leaves };
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state));
    renameSync(temporary, path);
  }

  return {
    async readCursor() { await ready; return memory.readCursor(); },
    async writeCursor(cursor) { await ready; await memory.writeCursor(cursor); await persist(); },
    async listCheckpoints() { await ready; return memory.listCheckpoints(); },
    async addCheckpoint(checkpoint) { await ready; await memory.addCheckpoint(checkpoint); await persist(); },
    async rollbackAbove(blockNumber) { await ready; await memory.rollbackAbove(blockNumber); await persist(); },
    async appendEvents(events) { await ready; const stored = await memory.appendEvents(events); await persist(); return stored; },
    async appendSnapshot(snapshot) { await ready; await memory.appendSnapshot(snapshot); await persist(); },
    async listEvents() { await ready; return memory.listEvents(); },
    async listSnapshots() { await ready; return memory.listSnapshots(); },
    async putLeaves(leaves) { await ready; await memory.putLeaves(leaves); await persist(); },
    async listLeaves() { await ready; return memory.listLeaves(); },
  };
}
