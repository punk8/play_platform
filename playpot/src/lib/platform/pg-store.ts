import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from '@/lib/db';
import type { Checkpoint, Cursor, Hex, IndexedEvent, PlatformStore, Snapshot, StoredLeaf } from './indexer';
import { platformCheckpoints, platformCursor, platformEvents, platformSnapshots, polLeaves } from './schema';

/**
 * The Postgres implementation of the store port, scoped to one chain.
 *
 * Exercised against a real PostgreSQL in `tests/postgres/platform-store.test.mjs`, which also runs the same
 * script against the in-memory store and requires both to agree. That conformance test exists because they
 * once did not: `putLeaves` replaced a row in memory and kept the first write here, so the same republished
 * allocation set produced different proofs locally and in production.
 */
export function createPgStore(chainId: number): PlatformStore {
  return {
    async readCursor() {
      const [row] = await db().select().from(platformCursor).where(eq(platformCursor.chainId, chainId)).limit(1);
      return row ? { chainId, blockNumber: row.blockNumber, blockHash: row.blockHash as Hex } : null;
    },
    async writeCursor(cursor: Cursor | null) {
      if (cursor === null) {
        await db().delete(platformCursor).where(eq(platformCursor.chainId, chainId));
        return;
      }
      await db().insert(platformCursor).values({ chainId, blockNumber: cursor.blockNumber, blockHash: cursor.blockHash })
        .onConflictDoUpdate({ target: platformCursor.chainId, set: { blockNumber: cursor.blockNumber, blockHash: cursor.blockHash } });
    },
    async listCheckpoints() {
      const rows = await db().select().from(platformCheckpoints).where(eq(platformCheckpoints.chainId, chainId)).orderBy(asc(platformCheckpoints.blockNumber));
      return rows.map(row => ({ chainId, blockNumber: row.blockNumber, blockHash: row.blockHash as Hex }));
    },
    async addCheckpoint(checkpoint: Checkpoint) {
      await db().insert(platformCheckpoints).values({ chainId, blockNumber: checkpoint.blockNumber, blockHash: checkpoint.blockHash }).onConflictDoNothing();
    },
    async rollbackAbove(blockNumber: number) {
      await db().delete(platformEvents).where(and(eq(platformEvents.chainId, chainId), gt(platformEvents.blockNumber, blockNumber)));
      await db().delete(platformSnapshots).where(and(eq(platformSnapshots.chainId, chainId), gt(platformSnapshots.blockNumber, blockNumber)));
      await db().delete(platformCheckpoints).where(and(eq(platformCheckpoints.chainId, chainId), gt(platformCheckpoints.blockNumber, blockNumber)));
    },
    async appendEvents(events: readonly IndexedEvent[]) {
      if (events.length === 0) return 0;
      const inserted = await db().insert(platformEvents).values(events.map(event => ({
        chainId, blockNumber: event.blockNumber, blockHash: event.blockHash, txHash: event.txHash, logIndex: event.logIndex,
        address: event.address, contract: event.contract, name: event.name, args: event.args,
      }))).onConflictDoNothing().returning({ id: platformEvents.id });
      return inserted.length;
    },
    async appendSnapshot(snapshot: Snapshot) {
      await db().insert(platformSnapshots).values({ chainId, blockNumber: snapshot.blockNumber, values: snapshot.values })
        .onConflictDoUpdate({ target: [platformSnapshots.chainId, platformSnapshots.blockNumber], set: { values: snapshot.values } });
    },
    async listEvents() {
      const rows = await db().select().from(platformEvents).where(eq(platformEvents.chainId, chainId)).orderBy(asc(platformEvents.blockNumber), asc(platformEvents.logIndex));
      return rows.map(row => ({
        chainId, blockNumber: row.blockNumber, blockHash: row.blockHash as Hex, txHash: row.txHash as Hex, logIndex: row.logIndex,
        address: row.address as Hex, contract: row.contract as IndexedEvent['contract'], name: row.name as IndexedEvent['name'],
        args: row.args as IndexedEvent['args'],
      }));
    },
    async listSnapshots() {
      const rows = await db().select().from(platformSnapshots).where(eq(platformSnapshots.chainId, chainId)).orderBy(asc(platformSnapshots.blockNumber));
      return rows.map(row => ({ chainId, blockNumber: row.blockNumber, values: row.values as Snapshot['values'] }));
    },
    async putLeaves(leaves: readonly StoredLeaf[]) {
      for (const leaf of leaves) {
        await db().insert(polLeaves).values({
          chainId, rootId: leaf.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary.toLowerCase(), houseId: leaf.houseId,
          asset: leaf.asset.toLowerCase(), rawAmount: leaf.rawAmountAtoms, trancheId: leaf.trancheId, proof: [...leaf.proof], protocolId: leaf.protocolId, bucket: leaf.bucket,
        }).onConflictDoUpdate({
          target: [polLeaves.chainId, polLeaves.rootId, polLeaves.trancheId, polLeaves.allocationId],
          set: {
            beneficiary: leaf.beneficiary.toLowerCase(), houseId: leaf.houseId, asset: leaf.asset.toLowerCase(),
            rawAmount: leaf.rawAmountAtoms, proof: [...leaf.proof],
            protocolId: leaf.protocolId, bucket: leaf.bucket,
          },
        });
      }
    },
    async listLeaves() {
      const rows = await db().select().from(polLeaves).where(eq(polLeaves.chainId, chainId)).orderBy(asc(polLeaves.rootId), asc(polLeaves.allocationId), asc(polLeaves.trancheId));
      return rows.map(row => ({
        rootId: row.rootId, allocationId: row.allocationId, beneficiary: row.beneficiary, houseId: row.houseId, asset: row.asset,
        rawAmountAtoms: row.rawAmount, trancheId: row.trancheId, proof: row.proof as string[], protocolId: row.protocolId, bucket: row.bucket,
      }));
    },
  };
}
