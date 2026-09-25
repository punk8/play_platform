/**
 * The NAV publisher's chain side: find the epoch that needs a snapshot, read what the platform held at that epoch's
 * last block, compute the figure with the pure calculator, write the evidence file, propose it with the publisher
 * key, and write the Safe file that confirms it after the challenge period.
 *
 * Every read is taken **at the epoch's last block**. An RPC that has pruned that block's state cannot answer, and
 * the step says so rather than reading the head instead: a snapshot of the wrong block is worse than none. On a
 * chain with sub-second blocks that means running within minutes of the epoch closing, or pointing at an archive
 * node.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodeFunctionData, parseAbi, stringToHex, type Account, type Address, type Hex } from 'viem';
import { computeNAV, type NAVResult } from '../nav-calculator/index';
import { blockAtOrAfter, read, send, type Clients } from './chain';
import { buildNavInput, decideNavEpoch, type NavJobConfig, type NavReads, type SnapshotRead } from './nav';
import { amountsForLiquidity } from './v3-math';

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const FEED = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);
const NPM = parseAbi(['function positions(uint256) view returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128)']);
const POOL = parseAbi(['function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)']);
const STATUS = ['none', 'proposed', 'confirmed', 'voided'] as const;

function bigintJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

export type NavStepConfig = NavJobConfig & Readonly<{ stateDir: string; firstBlock: number }>;

export async function navStep(c: Clients, publisher: Account, config: NavStepConfig): Promise<Readonly<{ line: string; tx?: Hex }>> {
  const currentEpoch = Number(await read<bigint>(c, 'epochs', 'EpochManager', 'currentEpoch'));
  const count = Number(await read<bigint>(c, 'nav', 'NAVRegistry', 'snapshotCount'));
  const snapshots: SnapshotRead[] = [];
  for (let id = count; id >= 1 && snapshots.length < 8; id--) {
    const s = await read<{ epochId: bigint; toBlock: bigint; status: number }>(c, 'nav', 'NAVRegistry', 'snapshotOf', [BigInt(id)]);
    snapshots.push({ id, epochId: Number(s.epochId), toBlock: Number(s.toBlock), status: STATUS[s.status] as SnapshotRead['status'] });
  }
  const now = Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp);
  const target = currentEpoch - 1;
  const epochEnd = target >= 1 ? Number(await read<bigint>(c, 'epochs', 'EpochManager', 'epochEnd', [BigInt(target)])) : 0;
  const action = decideNavEpoch({ currentEpoch, epochEnd, now, graceSeconds: config.graceSeconds, snapshots });
  if (action.kind === 'none') return { line: action.reason };

  // The block range: from after the last standing snapshot to the last block before the next epoch began.
  const head = Number(await c.pub.getBlockNumber({ cacheTime: 0 }));
  const lastToBlock = Number(await read<bigint>(c, 'nav', 'NAVRegistry', 'lastToBlock'));
  const standing = snapshots.filter(s => s.status !== 'voided');
  const fromBlock = Math.max(config.firstBlock, lastToBlock + 1, ...standing.map(s => s.toBlock + 1));
  const toBlock = (await blockAtOrAfter(c.pub, epochEnd, fromBlock, head)) - 1;
  if (toBlock <= fromBlock) return { line: `epoch ${action.epochId}: no block range after block ${fromBlock - 1} to snapshot yet` };
  const at = { blockNumber: BigInt(toBlock) } as const;
  const blockTime = Number((await c.pub.getBlock(at)).timestamp);

  let reads: NavReads;
  try {
    reads = await readAt(c, config, action.epochId, fromBlock, toBlock, blockTime);
  } catch (error) {
    throw new Error(`epoch ${action.epochId}: the state at block ${toBlock} could not be read (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); an RPC that prunes old state needs this step to run soon after the epoch closes, or an archive node`);
  }
  const input = buildNavInput(config, reads);
  const result: NAVResult = computeNAV(input);
  const dir = path.join(config.stateDir, 'nav');
  mkdirSync(dir, { recursive: true });
  const evidence = path.join(dir, `nav-epoch-${String(action.epochId).padStart(5, '0')}.json`);
  writeFileSync(evidence, `${bigintJson({ input, result })}\n`);

  const tx = await send(c, publisher, c.at('nav'), 'NAVRegistry', 'propose', [{
    expectedId: BigInt(count + 1), epochId: BigInt(action.epochId), fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock),
    externalAssets: BigInt(result.externalAssets), externalLiabilities: BigInt(result.externalLiabilities), completeSupply: BigInt(result.completeSupply),
    inputsHash: result.inputsHash as Hex, algorithmVersion: stringToHex(config.algorithmVersion, { size: 32 }),
  }]);
  const snapshot = await read<{ challengeDeadline: bigint }>(c, 'nav', 'NAVRegistry', 'snapshotOf', [BigInt(count + 1)]);
  const deadline = Number(snapshot.challengeDeadline);
  const nav = c.at('nav');
  writeFileSync(path.join(dir, `nav-epoch-${String(action.epochId).padStart(5, '0')}-confirm.safe.json`), `${bigintJson({
    version: '1.0', chainId: String(c.chain.id), createdAt: 0,
    meta: {
      name: `Confirm the NAV snapshot of epoch ${action.epochId}`,
      description: `The Safe confirms NAV snapshot #${count + 1} (b = ${result.backingPerPot} per whole POT) after the challenge period ends at ${new Date(deadline * 1000).toISOString()} (unix ${deadline}). Check the evidence file ${path.basename(evidence)} first; its keccak is ${result.inputsHash}.`,
      txBuilderVersion: '1.16.5', createdFromSafeAddress: c.at('safe'), createdFromOwnerAddress: '', checksum: '',
    },
    transactions: [{ to: nav, value: '0', data: encodeFunctionData({ abi: c.abi('NAVRegistry'), functionName: 'confirm', args: [BigInt(count + 1)] }), contractMethod: null, contractInputsValues: null }],
  })}\n`);
  return { line: `epoch ${action.epochId}: NAV #${count + 1} proposed, b = ${result.backingPerPot} per POT over blocks ${fromBlock}-${toBlock}`, tx };
}

async function readAt(c: Clients, config: NavJobConfig, epochId: number, fromBlock: number, toBlock: number, blockTime: number): Promise<NavReads> {
  const at = { blockNumber: BigInt(toBlock) } as const;
  const addressOf = (keyOrAddress: string): Address => (/^0x[0-9a-fA-F]{40}$/.test(keyOrAddress) ? keyOrAddress : c.at(keyOrAddress)) as Address;
  const unitAddress = c.at('unit');
  const unitDecimals = Number(await c.pub.readContract({ address: unitAddress, abi: parseAbi(['function decimals() view returns (uint8)']), functionName: 'decimals' }));
  const balances: { holder: string; asset: string; amount: bigint }[] = [];
  for (const holder of config.holders) {
    for (const asset of config.assets) {
      const amount = await c.pub.readContract({ address: asset.address as Address, abi: ERC20, functionName: 'balanceOf', args: [addressOf(holder)], ...at });
      balances.push({ holder: addressOf(holder).toLowerCase(), asset: asset.address.toLowerCase(), amount });
    }
  }
  const usesWeth = config.assets.some(a => a.price === 'weth') || config.liabilities.some(l => l.price === 'weth');
  let unitPerWeth: NavReads['unitPerWeth'] = null;
  if (usesWeth) {
    const [value, updatedAt] = (await c.pub.readContract({ address: c.at('potOracle'), abi: c.abi('PotPriceOracle'), functionName: 'unitPerWeth', ...at })) as readonly [bigint, bigint];
    unitPerWeth = { value, source: `PotPriceOracle.unitPerWeth ${c.at('potOracle').toLowerCase()}`, at: Number(updatedAt) };
  }
  const feeds: Record<string, { answer: bigint; updatedAt: number }> = {};
  for (const p of [...config.assets.map(a => a.price), ...config.liabilities.map(l => l.price)]) {
    if (p === 'unit' || p === 'weth' || feeds[p.feed.toLowerCase()]) continue;
    const [, answer, , updatedAt] = await c.pub.readContract({ address: p.feed as Address, abi: FEED, functionName: 'latestRoundData', ...at });
    feeds[p.feed.toLowerCase()] = { answer, updatedAt: Number(updatedAt) };
  }
  let pol: NavReads['pol'] = null;
  if (config.includePol) {
    const tokenId = await c.pub.readContract({ address: c.at('polManager'), abi: c.abi('POLManager'), functionName: 'positionId', ...at }) as bigint;
    if (tokenId !== BigInt(0)) {
      const npm = c.at('positionManager');
      const p = await c.pub.readContract({ address: npm, abi: NPM, functionName: 'positions', args: [tokenId], ...at });
      const pool = await c.pub.readContract({ address: c.at('polManager'), abi: c.abi('POLManager'), functionName: 'pool', ...at }) as Address;
      const [sqrtP] = await c.pub.readContract({ address: pool, abi: POOL, functionName: 'slot0', ...at });
      const { amount0, amount1 } = amountsForLiquidity(sqrtP, Number(p[5]), Number(p[6]), p[7]);
      // What the position already owes (collected on the next poke) is the vault's too; fees not yet accounted by the
      // pool are left out until they are, which errs low.
      pol = { tokenId: Number(tokenId), token0: p[2], token1: p[3], amount0: amount0 + p[10], amount1: amount1 + p[11], venue: npm };
    }
  }
  const strategies: { adapter: string; value: bigint }[] = [];
  for (const adapter of config.strategies) {
    const value = await c.pub.readContract({ address: adapter as Address, abi: parseAbi(['function positionValue() view returns (uint256)']), functionName: 'positionValue', ...at });
    strategies.push({ adapter, value });
  }
  const completeSupply = await c.pub.readContract({ address: c.at('pot'), abi: parseAbi(['function completeSupply() view returns (uint256)']), functionName: 'completeSupply', ...at });
  return {
    chainId: c.chain.id, epochId, fromBlock, toBlock, blockTime,
    excluded: { pot: c.at('pot'), play: c.at('play') },
    completeSupply, unitDecimals, unitAddress, unitPerWeth, feeds, balances, pol, strategies,
  };
}
