/**
 * The chain side of the market jobs: each step reads what its decision in `market.ts` needs, sends at most one
 * transaction, and keeps what must survive a restart in a small state file.
 *
 * A contract's refusal that describes the market rather than the operator — a pool too thin to quote, a feed too
 * old to price, a window not yet observed — is reported as the step's line and is not a failure: the operator did
 * nothing wrong, and alerting on it would train people to ignore alerts. Anything else throws.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, parseAbi, parseAbiItem, type Abi, type Account, type Address, type Hex } from 'viem';
import { read, send, type Clients } from './chain';
import {
  accumulateVolume, decideBuyback, decidePoke, decideQuote, decideVolumeReport, DESTINATIONS, emptyVolume, volumeEvidence,
  type BuyRule, type BuybackRead, type QuoteProgramRead, type SwapRead, type VolumeState,
} from './market';

const SWAP = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');
const BALANCE_OF = parseAbi(['function balanceOf(address) view returns (uint256)']);
const COMPLETE_SUPPLY = parseAbi(['function completeSupply() view returns (uint256)']);
const PERIOD_OPENED = parseAbiItem('event PeriodOpened(uint64 indexed periodId, uint256 available, uint256 buybackBudget, uint256 partnerBudget, uint256 carriedIn)');

/** The refusals that describe the market, by error name. */
const MARKET_REFUSALS = new Set([
  'TooThin', 'ObservationTooShort', 'PoolNotCreated', 'FeedStale', 'FeedAnswerInvalid', 'SequencerDown', 'SequencerRecovering',
  'SpotDeviates', 'UnsupportedAsset', 'PriceStale', 'DepthTooThin', 'ParticipationExceeded', 'SlippageExceeded',
]);

export type StepResult = Readonly<{ line: string; tx?: Hex }>;

/** The error's name and arguments, decoded against every ABI the call can revert through, or null. */
export function explainRevert(error: unknown, abis: readonly Abi[]): Readonly<{ name: string; text: string }> | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk(e => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (!reverted) return null;
  if (reverted.data?.errorName) {
    const args = (reverted.data.args ?? []).map(String).join(', ');
    return { name: reverted.data.errorName, text: `${reverted.data.errorName}(${args})` };
  }
  const raw = (reverted as unknown as { raw?: Hex }).raw;
  if (raw) {
    for (const abi of abis) {
      try {
        const decoded = decodeErrorResult({ abi, data: raw });
        return { name: decoded.errorName, text: `${decoded.errorName}(${(decoded.args ?? []).map(String).join(', ')})` };
      } catch { /* not this ABI's */ }
    }
  }
  return null;
}

/** Every error the named contracts declare, for decoding a refusal that surfaces through any of them. */
export function errorAbi(c: Clients, artifacts: readonly string[]): Abi {
  return artifacts.flatMap(name => c.abi(name).filter(item => item.type === 'error')) as Abi;
}

async function chainNow(c: Clients): Promise<number> {
  return Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp);
}

function loadJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
}

function saveJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------------------------

export async function oracleStep(c: Clients, account: Account): Promise<StepResult> {
  const oracle = c.at('potOracle');
  let poolExists = true;
  try {
    await read<Address>(c, 'potOracle', 'PotPriceOracle', 'pool');
  } catch {
    poolExists = false;
  }
  const checkpoints = poolExists ? Number(await read<bigint>(c, 'potOracle', 'PotPriceOracle', 'checkpointCount')) : 0;
  const last = checkpoints > 0 ? await read<{ timestamp: number }>(c, 'potOracle', 'PotPriceOracle', 'checkpointAt', [BigInt(checkpoints - 1)]) : null;
  const spacing = Number(await read<number>(c, 'potOracle', 'PotPriceOracle', 'CHECKPOINT_SPACING'));
  const action = decidePoke({ poolExists, checkpoints, lastCheckpointAt: last ? Number(last.timestamp) : null, spacing, now: await chainNow(c) });
  if (action.kind === 'none') return { line: action.reason };
  const tx = await send(c, account, oracle, 'PotPriceOracle', 'poke', []);
  return { line: `checkpoint recorded: ${action.reason}`, tx };
}

export async function quoteStep(c: Clients, account: Account, config: Readonly<{ refreshBeforeSeconds: number; leadSeconds: number }>): Promise<StepResult> {
  const count = Number(await read<bigint>(c, 'bonds', 'BondDepository', 'programCount'));
  const programs: QuoteProgramRead[] = [];
  for (let id = 1; id <= count; id++) {
    const p = await read<{ exists: boolean; closed: boolean; opensAt: bigint; closesAt: bigint }>(c, 'bonds', 'BondDepository', 'programOf', [BigInt(id)]);
    const q = await read<{ expiresAt: bigint }>(c, 'bonds', 'BondDepository', 'quoteOf', [BigInt(id)]);
    programs.push({ programId: id, exists: p.exists, closed: p.closed, opensAt: Number(p.opensAt), closesAt: Number(p.closesAt), quoteExpiresAt: Number(q.expiresAt) });
  }
  const action = decideQuote(programs, await chainNow(c), config.refreshBeforeSeconds, config.leadSeconds);
  if (action.kind === 'none') return { line: action.reason };
  try {
    const tx = await send(c, account, c.at('bondQuoter'), 'OracleBondQuoter', 'refresh', [BigInt(action.programId)]);
    return { line: `quote refreshed: ${action.reason}`, tx };
  } catch (error) {
    const why = explainRevert(error, [errorAbi(c, ['OracleBondQuoter', 'PotPriceOracle', 'BondDepository'])]);
    if (why && MARKET_REFUSALS.has(why.name)) return { line: `program ${action.programId}: no quote can be published — ${why.text}` };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------

export type VolumeConfig = Readonly<{ logChunk: number; maxBlocksPerStep: number; minReportIntervalSeconds: number; firstBlock: number; stateDir: string }>;

async function periodOpenedAt(c: Clients, periodId: bigint, from: number, to: number, chunk: number): Promise<number | null> {
  for (let start = from; start <= to; start += chunk) {
    const logs = await c.pub.getLogs({ address: c.at('capitalPolicy'), event: PERIOD_OPENED, args: { periodId }, fromBlock: BigInt(start), toBlock: BigInt(Math.min(to, start + chunk - 1)) });
    if (logs.length > 0) return Number(logs[0].blockNumber);
  }
  return null;
}

export async function volumeStep(c: Clients, account: Account, config: VolumeConfig): Promise<StepResult> {
  const periodId = await read<bigint>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'currentPeriod');
  if (periodId === BigInt(0)) return { line: 'no buyback period has been opened' };
  const period = await read<{ open: boolean; closed: boolean }>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'periodOf', [periodId]);
  if (!period.open || period.closed) return { line: `period ${periodId} is not open` };
  let pool: Address;
  try {
    pool = await read<Address>(c, 'potOracle', 'PotPriceOracle', 'pool');
  } catch {
    return { line: 'the POT pool does not exist yet; no volume can have traded' };
  }
  const head = Number(await c.pub.getBlockNumber({ cacheTime: 0 }));
  const file = path.join(config.stateDir, 'volume', `period-${String(periodId).padStart(5, '0')}.json`);
  let state = loadJson<VolumeState | null>(file, null);
  if (!state) {
    const opened = await periodOpenedAt(c, periodId, config.firstBlock, head, config.logChunk);
    if (opened === null) throw new Error(`period ${periodId} is open but its PeriodOpened event was not found from block ${config.firstBlock}`);
    state = emptyVolume(Number(periodId), pool, opened);
  }
  const to = Math.min(head, state.scannedTo + config.maxBlocksPerStep);
  if (to > state.scannedTo) {
    // Priced before anything is read, so a feed that cannot price refuses the whole range rather than half of it.
    let unitPerWeth: bigint;
    try {
      [unitPerWeth] = await read<readonly [bigint, bigint]>(c, 'potOracle', 'PotPriceOracle', 'unitPerWeth');
    } catch (error) {
      const why = explainRevert(error, [errorAbi(c, ['PotPriceOracle'])]);
      if (why && MARKET_REFUSALS.has(why.name)) return { line: `period ${periodId}: volume not valued — ${why.text}` };
      throw error;
    }
    const weth = (await read<Address>(c, 'potOracle', 'PotPriceOracle', 'WETH')).toLowerCase();
    const pot = (await read<Address>(c, 'potOracle', 'PotPriceOracle', 'POT')).toLowerCase();
    const wethIs0 = weth < pot;
    const swaps: SwapRead[] = [];
    for (let start = state.scannedTo + 1; start <= to; start += config.logChunk) {
      const logs = await c.pub.getLogs({ address: pool, event: SWAP, fromBlock: BigInt(start), toBlock: BigInt(Math.min(to, start + config.logChunk - 1)) });
      for (const log of logs) {
        const leg = wethIs0 ? log.args.amount0! : log.args.amount1!;
        swaps.push({ blockNumber: Number(log.blockNumber), txHash: log.transactionHash!, logIndex: Number(log.logIndex), wethAmount: leg < BigInt(0) ? -leg : leg, recipient: log.args.recipient!, sender: log.args.sender! });
      }
    }
    state = accumulateVolume(state, swaps, to, unitPerWeth, [c.at('buyback')]);
    saveJson(file, state);
  }
  const now = Number((await c.pub.getBlock({ blockNumber: BigInt(state.scannedTo) })).timestamp);
  const action = decideVolumeReport(state, now, config.minReportIntervalSeconds);
  if (action.kind === 'none') return { line: action.reason };
  const tx = await send(c, account, c.at('buybackVenue'), 'UniswapV3BuybackVenue', 'reportVolume', [periodId, BigInt(action.volume), BigInt(now), volumeEvidence(state)]);
  saveJson(file, { ...state, reported: action.volume, reportedAt: now });
  return { line: `volume reported: ${action.reason}`, tx };
}

// ---------------------------------------------------------------------------------------------------------------

export async function buybackStep(c: Clients, account: Account, rules: readonly BuyRule[], stateDir: string): Promise<StepResult> {
  const periodId = await read<bigint>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'currentPeriod');
  if (periodId === BigInt(0)) return { line: 'no buyback period has been opened' };
  const venue = c.at('buybackVenue');
  const period = await read<{ open: boolean; closed: boolean }>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'periodOf', [periodId]);
  const limits = await read<readonly [bigint, bigint, number, number, bigint]>(c, 'buyback', 'BuybackExecutor', 'limits');
  let observation: BuybackRead['observation'];
  try {
    const o = await read<{ referencePrice: bigint; periodVolume: bigint }>(c, 'buybackVenue', 'UniswapV3BuybackVenue', 'observe', [periodId]);
    observation = { referencePrice: o.referencePrice, periodVolume: o.periodVolume };
  } catch (error) {
    const why = explainRevert(error, [errorAbi(c, ['UniswapV3BuybackVenue', 'PotPriceOracle'])]);
    if (!why) throw error;
    observation = { refused: why.text };
  }
  const file = path.join(stateDir, 'buyback.json');
  const state = loadJson<{ lastBuyAt: Record<string, number> }>(file, { lastBuyAt: {} });
  const unit = await read<Address>(c, 'buyback', 'BuybackExecutor', 'CASH');
  const readBuyback: BuybackRead = {
    now: await chainNow(c),
    periodId: Number(periodId),
    periodOpen: period.open && !period.closed,
    paused: await read<boolean>(c, 'buyback', 'BuybackExecutor', 'paused'),
    remainingBuyback: period.open ? await read<bigint>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'remaining', [periodId, false]) : BigInt(0),
    remainingPartner: period.open ? await read<bigint>(c, 'capitalPolicy', 'CapitalAllocationPolicy', 'remaining', [periodId, true]) : BigInt(0),
    maxBatch: limits[0],
    maxParticipationBps: Number(limits[3]),
    spentOnVenue: await read<bigint>(c, 'buyback', 'BuybackExecutor', 'spentOnVenue', [periodId, venue]),
    cash: await c.pub.readContract({ address: unit, abi: BALANCE_OF, functionName: 'balanceOf', args: [c.at('buyback')] }),
    monthRoom: rules.some(rule => rule.destination === 'PartnerDelivery') ? await monthRoomOf(c) : BigInt(0),
    observation,
    lastBuyAt: state.lastBuyAt,
  };
  const action = decideBuyback(readBuyback, rules);
  if (action.kind === 'none') return { line: action.reason };
  try {
    const tx = await send(c, account, c.at('buyback'), 'BuybackExecutor', 'execute', [periodId, DESTINATIONS.indexOf(action.destination), venue, action.spend, action.minPotOut]);
    saveJson(file, { lastBuyAt: { ...state.lastBuyAt, [String(action.rule)]: readBuyback.now } });
    return { line: `bought: ${action.reason}`, tx };
  } catch (error) {
    const why = explainRevert(error, [errorAbi(c, ['BuybackExecutor', 'UniswapV3BuybackVenue', 'PotPriceOracle', 'CapitalAllocationPolicy', 'CapitalAllocationController'])]);
    // The month filled between the read and the send, or the fill beat the price the room was sized at. The rule
    // waits its interval as if it had bought, so a full month cannot hold the other rules back behind it.
    if (why?.name === 'MonthlyCapExceeded') {
      saveJson(file, { lastBuyAt: { ...state.lastBuyAt, [String(action.rule)]: readBuyback.now } });
      return { line: `no buy: ${why.text}; rule ${action.rule} waits its interval` };
    }
    if (why && MARKET_REFUSALS.has(why.name)) return { line: `no buy: ${why.text}` };
    throw error;
  }
}

/** `$POT` atoms the month can still commit (V0.4 p20), counted as the ledger will count them: a month nothing has
 * used yet is snapshotted by its first use, so its cap is taken on the complete supply now. */
async function monthRoomOf(c: Clients): Promise<bigint> {
  const month = await read<bigint>(c, 'epochs', 'EpochManager', 'currentEpoch');
  if (month === BigInt(0)) return BigInt(0);
  if (!(await read<boolean>(c, 'controller', 'CapitalAllocationController', 'monthCheckpointed', [month]))) {
    const supply = await c.pub.readContract({ address: c.at('pot'), abi: COMPLETE_SUPPLY, functionName: 'completeSupply' });
    return (supply * await read<bigint>(c, 'controller', 'CapitalAllocationController', 'MONTHLY_CAP_BPS')) / BigInt(10_000);
  }
  const cap = await read<bigint>(c, 'controller', 'CapitalAllocationController', 'monthlyCap', [month]);
  const committed = await read<bigint>(c, 'controller', 'CapitalAllocationController', 'monthlyRewardCommitted', [month]);
  return cap > committed ? cap - committed : BigInt(0);
}
