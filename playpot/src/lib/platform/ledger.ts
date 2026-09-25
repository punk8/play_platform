import { createPublicClient, http, type Address } from 'viem';
import { hasDatabase } from '@/lib/db';
import { rewardManagerAbi } from './abi';
import { robinhoodChain, withLagRetry } from './chain';
import { platformConfig } from './config';
import { demoLedgerInput } from './demo';
import { createFileStore } from './file-store';
import type { PlatformStore } from './indexer';
import { createPgStore } from './pg-store';
import { buildLedger, unlockKey, walletDistributions, withUnlockTimes, type PlatformLedger, type WalletDistributions } from './read-model';

/** The most tranches one wallet request asks the chain about; beyond it a leaf keeps the ledger's answer. */
const UNLOCK_READ_LIMIT = 200;

/** Postgres in production; a JSON file (`PLATFORM_LEDGER_FILE`, local development only) takes precedence when set. */
export function resolveStore(chainId: number): PlatformStore | null {
  const file = process.env.PLATFORM_LEDGER_FILE;
  if (file) return createFileStore(file, chainId);
  return hasDatabase() ? createPgStore(chainId) : null;
}

/** The public ledger as the pages and the API see it: empty and honest when the chain or the tables are not wired. */
export async function loadLedger(): Promise<PlatformLedger> {
  const config = platformConfig();
  if (config === null) {
    const demo = demoLedgerInput();
    if (demo) return Object.freeze({ ...buildLedger(demo), simulated: true });
    return buildLedger({ config: null, cursor: null, events: [], snapshots: [], leaves: [] });
  }
  const store = resolveStore(config.chainId);
  if (store === null) return buildLedger({ config, cursor: null, events: [], snapshots: [], leaves: [] });
  try {
    const [cursor, events, snapshots, leaves] = await Promise.all([store.readCursor(), store.listEvents(), store.listSnapshots(), store.listLeaves()]);
    return buildLedger({ config, cursor, events, snapshots, leaves });
  } catch (error) {
    console.error('platform ledger read failed', error instanceof Error ? error.message : error);
    const empty = buildLedger({ config, cursor: null, events: [], snapshots: [], leaves: [] });
    return Object.freeze({ ...empty, error: 'ledger unavailable' });
  }
}

export async function loadWalletDistributions(address: string): Promise<WalletDistributions | null> {
  const ledger = await loadLedger();
  if (ledger.error) return null;
  const distributions = walletDistributions(ledger, address);
  return ledger.simulated ? distributions : readUnlockTimes(distributions);
}

/**
 * Asks the chain when each confirmed, unclaimed tranche this wallet holds opens, at one block. The answer only
 * refines the status (see `withUnlockTimes`); if the chain cannot be read, the ledger's answer stands and the claim
 * itself still checks the time on chain.
 */
async function readUnlockTimes(distributions: WalletDistributions): Promise<WalletDistributions> {
  const config = platformConfig();
  const keys = [...new Set(distributions.leaves.filter(leaf => leaf.status === 'claimable' || leaf.status === 'locked').map(leaf => unlockKey(leaf.rootId, leaf.trancheId)))];
  if (config === null || !config.rpcUrl || keys.length === 0) return distributions;
  try {
    const pub = withLagRetry(createPublicClient({
      chain: robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl),
      transport: http(config.rpcUrl, { batch: true, timeout: 10_000, retryCount: 1 }),
    }));
    const block = await pub.getBlock({ blockTag: 'latest' });
    const readings = await Promise.all(keys.slice(0, UNLOCK_READ_LIMIT).map(async key => {
      const [rootId, trancheId] = key.split(':').map(part => BigInt(part));
      const unlockAt = await pub.readContract({
        address: config.addresses.manager as Address, abi: rewardManagerAbi, functionName: 'trancheUnlockTime', args: [rootId, trancheId], blockNumber: block.number,
      });
      return [key, Number(unlockAt)] as const;
    }));
    return withUnlockTimes(distributions, new Map(readings), Number(block.timestamp));
  } catch {
    return distributions;
  }
}
