import { createPublicClient, http, type Address } from 'viem';
import { snapshotAbi, STAGE_CONTRACTS } from './abi';
import { robinhoodChain } from './chain';
import type { PlatformConfig } from './config';
import type { Hex, LogSource } from './indexer';

/**
 * The month's reward commitment cap as the ledger will count it. A month is snapshotted by its first use (a
 * reservation, a purchase for partners, or anyone's checkpoint), and until then `monthlyCap` reads zero. The cap
 * that first use will take is the complete supply at the fixed rate, so that is the cap, marked pending.
 */
export function monthlyCapOf(read: Readonly<{ monthId: bigint; checkpointed: boolean; cap: bigint; completeSupply: bigint; capBps: bigint }>): Readonly<{ cap: bigint; pending: boolean }> {
  if (read.monthId === BigInt(0) || read.checkpointed) return { cap: read.cap, pending: false };
  return { cap: (read.completeSupply * read.capBps) / BigInt(10_000), pending: true };
}

/** The chain port over a public RPC: block hashes, raw logs of the platform contracts and the snapshot views. */
export function createRpcSource(config: PlatformConfig): LogSource {
  const client = createPublicClient({ chain: robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl), transport: http(config.rpcUrl || undefined, { timeout: 15_000, retryCount: 1 }) });
  const a = config.addresses;
  const staged = STAGE_CONTRACTS.map(key => a[key]).filter((value): value is string => typeof value === 'string');
  const contracts = [a.registry, a.collector, a.vault, a.controller, a.reserve, a.manager, a.distributor, ...(a.rounds ? [a.rounds] : []), ...staged] as Address[];
  const read = async <T,>(address: string, functionName: string, blockNumber: bigint, args: readonly unknown[] = []): Promise<T> =>
    (await client.readContract({ address: address as Address, abi: snapshotAbi, functionName: functionName as never, args: args as never, blockNumber })) as T;
  return {
    async head() {
      const block = await client.getBlock({ blockTag: 'latest' });
      return { number: Number(block.number), hash: block.hash.toLowerCase() as Hex };
    },
    async blockHash(blockNumber) {
      try {
        const block = await client.getBlock({ blockNumber: BigInt(blockNumber) });
        return block.hash.toLowerCase() as Hex;
      } catch {
        return null;
      }
    },
    async logs(fromBlock, toBlock) {
      return client.getLogs({ address: contracts, fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock) });
    },
    async snapshot(blockNumber) {
      const at = BigInt(blockNumber);
      const block = await client.getBlock({ blockNumber: at });
      const epochs = await read<Address>(a.controller, 'EPOCHS', at);
      const currentEpoch = await read<bigint>(epochs, 'currentEpoch', at);
      const indices = [0, 1, 2, 3];
      const [completeSupply, totalSupply, committedNotMinted, maxSupplyEffective, reserveBalance, distributorLiability, unitBalance, monthlyCap, monthlyCommitted, ledgerVersion, checkpointed, capBps] = await Promise.all([
        read<bigint>(a.pot, 'completeSupply', at),
        read<bigint>(a.pot, 'totalSupply', at),
        read<bigint>(a.pot, 'committedNotMinted', at),
        read<bigint>(a.pot, 'maxSupplyEffective', at),
        read<bigint>(a.reserve, 'balance', at),
        read<bigint>(a.distributor, 'liability', at),
        read<bigint>(a.unit, 'balanceOf', at, [a.vault]),
        read<bigint>(a.controller, 'monthlyCap', at, [currentEpoch]),
        read<bigint>(a.controller, 'monthlyRewardCommitted', at, [currentEpoch]),
        read<bigint>(a.controller, 'ledgerVersion', at),
        read<boolean>(a.controller, 'monthCheckpointed', at, [currentEpoch]),
        read<bigint>(a.controller, 'MONTHLY_CAP_BPS', at),
      ]);
      const month = monthlyCapOf({ monthId: currentEpoch, checkpointed, cap: monthlyCap, completeSupply, capBps });
      const bucketBudgets = await Promise.all(indices.map(index => read<bigint>(a.controller, 'bucketBudget', at, [BigInt(index)])));
      const bucketCommitted = await Promise.all(indices.map(index => read<bigint>(a.controller, 'bucketCommitted', at, [BigInt(index)])));
      return {
        blockTimestamp: block.timestamp.toString(),
        completeSupply: completeSupply.toString(),
        totalSupply: totalSupply.toString(),
        committedNotMinted: committedNotMinted.toString(),
        maxSupplyEffective: maxSupplyEffective.toString(),
        reserveBalance: reserveBalance.toString(),
        distributorLiability: distributorLiability.toString(),
        vaultBalances: [{ asset: a.unit, amount: unitBalance.toString() }],
        currentEpoch: currentEpoch.toString(),
        monthId: currentEpoch.toString(),
        monthlyCap: month.cap.toString(),
        monthlyCapPending: month.pending,
        monthlyCommitted: monthlyCommitted.toString(),
        bucketBudgets: bucketBudgets.map(value => value.toString()),
        bucketCommitted: bucketCommitted.map(value => value.toString()),
        ledgerVersion: ledgerVersion.toString(),
      };
    },
  };
}
