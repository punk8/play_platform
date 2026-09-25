/**
 * The whole-system deployment plan: every contract, in order, with its constructor arguments, the contracts it
 * creates, and the address each will have — predicted from the deployer's nonce before anything is sent.
 *
 * Three kinds of act follow the deployments, and the plan keeps them apart because they are authorised differently:
 *
 * - **Deployer calls.** The only things the deployer ever does after creating contracts: one-time wiring that only
 *   the deploying account may perform (`FounderCharter.setRegistry`, `MarketLiquidityVault.setManager`) and
 *   permissionless distributions of tables frozen at construction (`GenesisAllocator.distribute`,
 *   `PlayAllocation.distribute`). None of them leaves the deployer holding anything.
 * - **Governance calls.** Everything that needs an administrator. Every contract is constructed with the Timelock as
 *   its administrator, so these are one Timelock batch: the Safe schedules it, the delay passes, anyone executes it.
 *   There is no window in which the deployer administers anything, and so nothing for it to renounce.
 * - **Later decisions** (sale terms, pool terms, limits, `b_guard`, budgets) are not here at all. They are Timelock
 *   proposals of their own, built by `proposals.ts` when the decision exists.
 *
 * Pure: the same parameters, deployer and nonce give the same plan, byte for byte.
 */
import { encodeAbiParameters, encodePacked, getContractAddress, keccak256, stringToHex, type Hex } from 'viem';
import { checkGenesisTable, genesisTableHash, type GenesisCheck } from '../../platform-sim/genesis-table';
import { STAGES, checkParams, type Address, type AddressRef, type PlatformParams, type Stage } from './params';

export type PlanStage = Stage | 'governance';

export type Child = Readonly<{ key: string; artifact: string; source: string; getter: string; address: Address }>;

export type Deployment = Readonly<{
  key: string;
  artifact: string;
  source: string;
  stage: PlanStage;
  nonce: number;
  address: Address;
  args: readonly unknown[];
  children: readonly Child[];
  why: string;
}>;

export type Call = Readonly<{
  key: string;
  stage: PlanStage;
  target: string;
  to: Address;
  artifact: string;
  functionName: string;
  args: readonly unknown[];
  why: string;
}>;

export type RoleExpectation = Readonly<{ key: string; artifact: string; to: Address; role: string; roleId: Hex; holders: readonly Address[] }>;
export type StateCheck = Readonly<{ key: string; artifact: string; to: Address; functionName: string; args: readonly unknown[]; expect: unknown; why: string }>;

export type Plan = Readonly<{
  chainId: number;
  label: string;
  stages: readonly PlanStage[];
  deployer: Address;
  startNonce: number;
  deployments: readonly Deployment[];
  /** Every address the plan knows: deployed here, created by a deployment, carried over from an earlier run, or given. */
  addresses: Readonly<Record<string, Address>>;
  deployerCalls: readonly Call[];
  governanceCalls: readonly Call[];
  roles: readonly RoleExpectation[];
  checks: readonly StateCheck[];
  salt: Hex;
  genesis: Readonly<{ lines: readonly Readonly<{ id: string; vault: string; to: Address; amount: string }>[]; tableHash: Hex }> | null;
}>;

export class PlanError extends Error {}

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
export const DEFAULT_ADMIN_ROLE = `0x${'00'.repeat(32)}` as Hex;

export function roleId(name: string): Hex {
  return name === 'DEFAULT_ADMIN_ROLE' ? DEFAULT_ADMIN_ROLE : keccak256(stringToHex(name));
}

function label(text: string): Hex {
  return stringToHex(text, { size: 32 });
}

function lower(value: string): Address {
  return value.toLowerCase() as Address;
}

function predict(from: Address, nonce: number): Address {
  return lower(getContractAddress({ from, nonce: BigInt(nonce) }));
}

type Ctx = Readonly<{ p: PlatformParams; at: (key: string) => Address; genesis: GenesisCheck | null; table: Plan['genesis'] }>;

type Def = Readonly<{
  key: string;
  artifact: string;
  source: string;
  stage: PlanStage;
  args: (c: Ctx) => readonly unknown[];
  children?: readonly Readonly<{ key: string; artifact: string; source: string; getter: string }>[];
  why: string;
}>;

/** In deployment order. The order is also the nonce order, so it never changes for an existing plan. */
export const DEFS: readonly Def[] = Object.freeze([
  {
    key: 'timelock', artifact: 'PlatformTimelock', source: 'src/platform/PlatformTimelock.sol', stage: 'governance',
    args: c => [BigInt(c.p.governance.timelock.minDelaySeconds), [lower(c.p.governance.safe)], c.p.governance.timelock.executorsOpen ? [ZERO] : [lower(c.p.governance.safe)], ZERO],
    why: 'OpenZeppelin’s TimelockController, administering itself from its first block: the Safe proposes and cancels, and no account ever held its admin role',
  },
  // ---- K1: revenue, treasury, the calendar and the reward path. ----
  { key: 'epochs', artifact: 'EpochManager', source: 'src/platform/EpochManager.sol', stage: 'k1', args: c => [BigInt(c.p.calendar.t0), BigInt(c.p.calendar.epochLengthSeconds), BigInt(c.p.calendar.seasonEpochs)], why: 'the calendar everything downstream is anchored to. T0 and the length are immutable' },
  { key: 'receiverImpl', artifact: 'RevenueReceiver', source: 'src/platform/RevenueReceiver.sol', stage: 'k1', args: () => [], why: 'the implementation each dApp’s receiver is cloned from' },
  { key: 'treasury', artifact: 'TreasuryVault', source: 'src/platform/TreasuryVault.sol', stage: 'k1', args: c => [c.at('timelock')], why: 'protocol capital custody' },
  { key: 'registry', artifact: 'ProtocolRegistry', source: 'src/platform/ProtocolRegistry.sol', stage: 'k1', args: c => [c.at('timelock'), c.at('guardian'), c.at('receiverImpl')], why: 'one receiver per dApp; the address is the attribution' },
  { key: 'collector', artifact: 'RevenueCollector', source: 'src/platform/RevenueCollector.sol', stage: 'k1', args: c => [c.at('timelock'), c.at('registry'), c.at('epochs'), c.at('treasury')], why: 'sweeps a receiver into the treasury and records the epoch it belongs to' },
  { key: 'saleLineEscrow', artifact: 'GenesisLineEscrow', source: 'src/platform/GenesisLineEscrow.sol', stage: 'k1', args: c => [c.at('timelock'), label('sale-principal')], why: 'holds the sale principal line until the sale reserve exists; forwarded once by the Timelock' },
  { key: 'polLineEscrow', artifact: 'GenesisLineEscrow', source: 'src/platform/GenesisLineEscrow.sol', stage: 'k1', args: c => [c.at('timelock'), label('initial-pol')], why: 'the same for the initial liquidity line' },
  { key: 'teamVesting', artifact: 'GenesisVestingWallet', source: 'src/platform/GenesisVestingWallet.sol', stage: 'k1', args: c => vesting(c, 'team', c.p.pot.teamBeneficiary), why: 'the team line, vesting to the team multisig' },
  { key: 'ecosystemVesting', artifact: 'GenesisVestingWallet', source: 'src/platform/GenesisVestingWallet.sol', stage: 'k1', args: c => vesting(c, 'ecosystem', c.p.pot.ecosystemBeneficiary), why: 'the ecosystem line, vesting to the ecosystem multisig' },
  {
    key: 'pot', artifact: 'POTToken', source: 'src/platform/POTToken.sol', stage: 'k1',
    args: c => {
      const g = c.genesis!;
      const t = c.table!;
      return [g.token.name, g.token.symbol, BigInt(g.genesisAtoms), BigInt(g.maxSupplyEffectiveAtoms), c.at('timelock'), t.lines.map(line => ({ to: line.to, amount: BigInt(line.amount) })), t.tableHash];
    },
    children: [{ key: 'allocator', artifact: 'GenesisAllocator', source: 'src/platform/GenesisAllocator.sol', getter: 'GENESIS_ALLOCATOR' }],
    why: 'the token. It creates its own allocator and mints the whole genesis supply to it, so no line is ever unallocated',
  },
  { key: 'controller', artifact: 'CapitalAllocationController', source: 'src/platform/CapitalAllocationController.sol', stage: 'k1', args: c => [c.at('timelock'), c.at('pot'), c.at('epochs'), c.at('treasury'), BigInt(c.genesis!.draft.monthlyCapBps as number)], why: 'the budget ledger: reservations, monthly caps, cash commitments and the version every proposal is checked against' },
  { key: 'rewardReserve', artifact: 'RewardReserve', source: 'src/platform/RewardReserve.sol', stage: 'k1', args: c => [c.at('timelock'), c.at('pot'), c.at('controller')], why: 'holds reward inventory; pays only against a confirmed reservation. Named in the genesis table before it exists' },
  {
    key: 'rootManager', artifact: 'RewardRootManager', source: 'src/platform/RewardRootManager.sol', stage: 'k1',
    args: c => [c.at('timelock'), c.at('guardian'), c.at('controller'), c.at('rewardReserve'), BigInt(c.p.rewards.challengePeriodSeconds)],
    children: [{ key: 'rewardDistributor', artifact: 'RewardDistributor', source: 'src/platform/RewardDistributor.sol', getter: 'DISTRIBUTOR' }],
    why: 'proposes, challenges and confirms a reward root; creates the distributor claims are paid from',
  },
  // ---- Dailypot: the daily draw, and $PLAY. Its protocol share goes to the receiver the registry creates for it. ----
  {
    key: 'rounds', artifact: 'DailypotRounds', source: 'src/DailypotRounds.sol', stage: 'dailypot',
    args: c => [lower(c.p.assets.unit.address), BigInt(c.p.dailypot.t0), BigInt(c.p.dailypot.marginRounds), lower(c.p.dailypot.community), lower(c.p.dailypot.channel), c.at('dailypotReceiver')],
    children: [{ key: 'randomness', artifact: 'RoundRandomness', source: 'src/RoundRandomness.sol', getter: 'RANDOMNESS' }],
    why: 'the draw. No admin, no pause, no upgrade; it creates its own RoundRandomness',
  },
  {
    key: 'playAllocation', artifact: 'PlayAllocation', source: 'src/dailypot/PlayAllocation.sol', stage: 'dailypot',
    args: c => [c.p.play.name, c.p.play.symbol, c.p.play.lines.map(line => ({ label: label(line.label), to: typeof line.to === 'string' ? lower(line.to) : c.at((line.to as AddressRef).ref), amount: BigInt(line.amount) }))],
    children: [{ key: 'play', artifact: 'PlayToken', source: 'src/dailypot/PlayToken.sol', getter: 'TOKEN' }],
    why: 'the $PLAY allocation table. It creates the token, so the whole supply exists already committed to a frozen table',
  },
  {
    key: 'playSeason', artifact: 'PlaySeason', source: 'src/dailypot/PlaySeason.sol', stage: 'dailypot',
    args: c => [c.at('timelock'), c.at('play'), c.at('rounds'), BigInt(c.p.play.stablecoinUnit), BigInt(c.p.play.playUnit), BigInt(c.p.play.priceScale)],
    why: 'the per-round $PLAY reward, reading eligibility out of the round contract itself',
  },
  { key: 'playPriceReader', artifact: 'PlayPriceReader', source: 'src/dailypot/PlayPriceReader.sol', stage: 'dailypot', args: () => [], why: 'reads a round’s $PLAY price out of the market and applies every check its source configures; holds nothing and decides nothing' },
  {
    key: 'playPriceAdapter', artifact: 'PlayPriceAdapter', source: 'src/dailypot/PlayPriceAdapter.sol', stage: 'dailypot',
    args: c => [c.at('timelock'), c.at('playSeason'), c.at('playPriceReader')],
    why: 'prices each round of $PLAY from the market over the round’s own window, and is the only holder of the season’s PRICE_ROLE: nobody types a price in (v1.3 page 8). Its source is set once the PLAY pool exists',
  },
  // ---- K2: the founding sale, Seats and principal. ----
  { key: 'charter', artifact: 'FounderCharter', source: 'src/platform/FounderCharter.sol', stage: 'k2', args: c => [c.p.houses.charterName, c.p.houses.charterSymbol], why: 'the non-transferable identity a House is' },
  { key: 'houses', artifact: 'HouseRegistry', source: 'src/platform/HouseRegistry.sol', stage: 'k2', args: c => [c.at('timelock'), c.at('guardian'), c.at('charter'), lower(c.p.houses.rightsManifestHash)], why: 'one House per identity; issues the Charter' },
  {
    key: 'seats', artifact: 'SeatController', source: 'src/platform/SeatController.sol', stage: 'k2',
    args: c => [c.at('timelock'), c.at('guardian'), c.at('houses'), c.at('pot'), BigInt(c.p.seats.potPerSeat), BigInt(c.p.seats.seatCap), BigInt(c.p.seats.minLockSeconds), BigInt(c.p.seats.exitCooldownSeconds)],
    children: [
      { key: 'houseVault', artifact: 'HousePOTVault', source: 'src/platform/HousePOTVault.sol', getter: 'VAULT' },
      { key: 'saleReserve', artifact: 'SalePOTReserve', source: 'src/platform/SalePOTReserve.sol', getter: 'RESERVE' },
    ],
    why: 'the seat state machine and the principal invariant; creates the principal vault and the sale reserve',
  },
  {
    key: 'sale', artifact: 'GenesisSale', source: 'src/platform/GenesisSale.sol', stage: 'k2', args: c => [c.at('timelock'), c.at('houses'), c.at('seats'), c.at('epochs')],
    children: [{ key: 'saleEscrow', artifact: 'SaleEscrow', source: 'src/platform/SaleEscrow.sol', getter: 'ESCROW' }],
    why: 'the founding sale: freeze, subscribe, settle atomically, refund on failure; creates the escrow subscribers pay into',
  },
  {
    key: 'marketVault', artifact: 'MarketLiquidityVault', source: 'src/platform/MarketLiquidityVault.sol', stage: 'k2',
    args: c => { const [a, b] = pair(c); return [lower(c.p.assets.positionManager), a, b]; },
    why: 'protocol-owned liquidity in the POT/WETH pool; the position returns only to an authorised vault',
  },
  { key: 'polManager', artifact: 'POLManager', source: 'src/platform/POLManager.sol', stage: 'k2', args: c => [c.at('timelock'), c.at('guardian'), c.at('marketVault')], why: 'the only thing that moves that liquidity, behind the Timelock' },
  { key: 'seatPower', artifact: 'SeatPowerController', source: 'src/platform/SeatPowerController.sol', stage: 'k2', args: c => [c.at('timelock'), c.at('seats'), c.at('epochs')], why: 'the integral every later weight is taken from' },
  // ---- K3: partner distributions, growth, NAV, buybacks and what is reserved. ----
  {
    key: 'partnerManager', artifact: 'PartnerDistributionManager', source: 'src/platform/PartnerDistributionManager.sol', stage: 'k3',
    args: c => [c.at('timelock'), c.at('guardian'), c.at('epochs'), BigInt(c.p.partner.reviewPeriodSeconds)],
    children: [
      { key: 'partnerReserve', artifact: 'PartnerDistributionReserve', source: 'src/platform/PartnerDistributionReserve.sol', getter: 'RESERVE' },
      { key: 'partnerDistributor', artifact: 'PartnerDistributor', source: 'src/platform/PartnerDistributor.sol', getter: 'DISTRIBUTOR' },
    ],
    why: 'propose, fund, review, confirm; funding comes before confirmation. Creates the reserve and the distributor',
  },
  {
    key: 'growth', artifact: 'GrowthBudgetGovernor', source: 'src/platform/GrowthBudgetGovernor.sol', stage: 'k3', args: c => [c.at('timelock'), c.at('guardian'), c.at('houses'), c.at('seats'), c.at('seatPower')],
    children: [{ key: 'grantEscrow', artifact: 'GrantEscrow', source: 'src/platform/GrantEscrow.sol', getter: 'ESCROW' }],
    why: 'growth rounds weighted by last period’s settled seat power; creates the escrow that pays grants by milestone',
  },
  { key: 'nav', artifact: 'NAVRegistry', source: 'src/platform/NAVRegistry.sol', stage: 'k3', args: c => [c.at('timelock'), c.at('guardian'), BigInt(c.p.nav.challengePeriodSeconds)], why: 'the recorded backing per $POT, with a challenge period' },
  { key: 'capitalPolicy', artifact: 'CapitalAllocationPolicy', source: 'src/platform/CapitalAllocationPolicy.sol', stage: 'k3', args: c => [c.at('timelock')], why: 'what a period may spend buying $POT and paying partners, decided before the period runs' },
  { key: 'buyback', artifact: 'BuybackExecutor', source: 'src/platform/BuybackExecutor.sol', stage: 'k3', args: c => [c.at('timelock'), lower(c.p.assets.unit.address), c.at('pot'), c.at('capitalPolicy'), c.at('controller'), c.at('rewardReserve'), c.at('marketVault'), c.at('partnerReserve')], why: 'four destinations, four sets of books. No mint, no price floor, no path to a dedicated vault. $POT bought for partners counts against the ledger’s monthly cap' },
  { key: 'reservations', artifact: 'PlatformReservations', source: 'src/platform/PlatformReservations.sol', stage: 'k3', args: c => [c.at('nav'), c.at('controller'), c.at('capitalPolicy'), lower(c.p.assets.unit.address)], why: 'what the valued net assets have already been spoken for; the base of the strategy quota and of issuance' },
  {
    key: 'potOracle', artifact: 'PotPriceOracle', source: 'src/platform/oracles/PotPriceOracle.sol', stage: 'k3',
    args: c => [{
      factory: lower(c.p.venues.factory), pot: c.at('pot'), weth: lower(c.p.assets.weth), fee: c.p.venues.potPoolFee,
      ethUsd: lower(c.p.venues.ethUsdFeed), unitUsd: feedOrNone(c.p.venues.unitUsdFeed), sequencer: feedOrNone(c.p.venues.sequencerFeed),
      sequencerGrace: BigInt(c.p.venues.sequencerGraceSeconds), unitDecimals: c.p.assets.unit.decimals,
      maxFeedAge: BigInt(c.p.venues.maxFeedAgeSeconds), checkpointSpacing: c.p.venues.checkpointSpacingSeconds,
    }],
    why: 'the $POT price: the protocol pool’s time-weighted mean times Chainlink ETH/USD, with its own checkpoints for windows longer than the pool keeps',
  },
  {
    key: 'buybackVenue', artifact: 'UniswapV3BuybackVenue', source: 'src/platform/venues/UniswapV3BuybackVenue.sol', stage: 'k3',
    args: c => [c.at('timelock'), {
      executor: c.at('buyback'), router: lower(c.p.venues.router), cash: lower(c.p.assets.unit.address), pot: c.at('pot'), oracle: c.at('potOracle'),
      path: buybackPath(c), twapWindow: c.p.venues.buyback.twapWindowSeconds, maxSpotDeviationBps: c.p.venues.buyback.maxSpotDeviationBps,
      depthBandBps: c.p.venues.buyback.depthBandBps, polManager: c.at('polManager'),
    }],
    why: 'the market the executor buys on: SwapRouter02 along settlement → WETH → $POT, observed from the protocol’s own pool, with its internal fee measured',
  },
  // ---- K4: restricted external strategy. ----
  { key: 'strategy', artifact: 'StrategyManager', source: 'src/platform/StrategyManager.sol', stage: 'k4', args: c => [c.at('timelock'), lower(c.p.assets.unit.address), c.at('nav'), c.at('reservations'), c.at('treasury')], why: 'quota, concentration, cash floor and zero leverage, measured against unreserved net assets' },
  // ---- K5: issuance and bonds. ----
  { key: 'issuance', artifact: 'IssuanceController', source: 'src/platform/IssuanceController.sol', stage: 'k5', args: c => [c.at('timelock'), c.at('pot'), c.at('nav'), c.at('reservations'), c.at('epochs')], why: 'the only way new $POT comes into existence; a commitment is charged to the calendar month the chain is in' },
  { key: 'bonds', artifact: 'BondDepository', source: 'src/platform/BondDepository.sol', stage: 'k5', args: c => [c.at('timelock'), c.at('pot'), c.at('issuance'), c.at('treasury')], why: 'eligible assets in, a vesting commitment out, in one transaction; assets go to the treasury' },
  {
    key: 'bondQuoter', artifact: 'OracleBondQuoter', source: 'src/platform/oracles/OracleBondQuoter.sol', stage: 'k5',
    args: c => [{
      bonds: c.at('bonds'), oracle: c.at('potOracle'), unit: lower(c.p.assets.unit.address), window: c.p.venues.bonds.windowSeconds,
      validity: c.p.venues.bonds.validitySeconds, minDepth: BigInt(c.p.venues.bonds.minDepth), depthBandBps: c.p.venues.bonds.depthBandBps,
    }],
    why: 'the only quoter: publishes the oracle’s thirty-day reading and nothing else, and refuses a thin market',
  },
]);

function vesting(c: Ctx, id: 'team' | 'ecosystem', beneficiary: Address): readonly unknown[] {
  const line = c.genesis!.lines.find(item => item.id === id);
  if (!line?.vesting) throw new PlanError(`the genesis table has no vesting for the ${id} line`);
  const length = c.p.calendar.epochLengthSeconds;
  return [label(id), lower(beneficiary), BigInt(c.p.calendar.t0 + line.vesting.cliffEpochs * length), BigInt(line.vesting.vestingEpochs * length)];
}

/** A feed address, or the zero address for a feed the chain does not have. */
function feedOrNone(value: Address | 'none'): Address {
  return value === 'none' ? ZERO : lower(value);
}

/** settlement → WETH → $POT, as SwapRouter02 encodes a path; the last hop is the pool the oracle reads. */
function buybackPath(c: Ctx): Hex {
  return encodePacked(
    ['address', 'uint24', 'address', 'uint24', 'address'],
    [lower(c.p.assets.unit.address), c.p.venues.cashWethFee, lower(c.p.assets.weth), c.p.venues.potPoolFee, c.at('pot')],
  ).toLowerCase() as Hex;
}

/** The pool pair in the venue's order: token0 is the lower address. */
function pair(c: Ctx): readonly [Address, Address] {
  const pot = c.at('pot');
  const weth = lower(c.p.assets.weth);
  return pot < weth ? [pot, weth] : [weth, pot];
}

/** Roles each contract grants itself in its constructor, so the final role table is exact rather than a lower bound. */
export const CONSTRUCTOR_GRANTS: Readonly<Record<string, readonly (readonly [string, 'timelock' | 'guardian'])[]>> = Object.freeze({
  TreasuryVault: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  ProtocolRegistry: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['REGISTRAR_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  RevenueCollector: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  CapitalAllocationController: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['BUDGET_ROLE', 'timelock']],
  RewardReserve: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  RewardRootManager: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  PlaySeason: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  PlayPriceAdapter: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  HouseRegistry: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['REGISTRAR_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  SeatController: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  GenesisSale: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  POLManager: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  SeatPowerController: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  PartnerDistributionManager: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  GrowthBudgetGovernor: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  NAVRegistry: [['DEFAULT_ADMIN_ROLE', 'timelock'], ['GUARDIAN_ROLE', 'guardian']],
  CapitalAllocationPolicy: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  BuybackExecutor: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  StrategyManager: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  IssuanceController: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  BondDepository: [['DEFAULT_ADMIN_ROLE', 'timelock']],
  UniswapV3BuybackVenue: [['DEFAULT_ADMIN_ROLE', 'timelock']],
});

/** Every role constant each AccessControl contract declares; a role missing from the final table must have no holder. */
export const DECLARED_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  PlatformTimelock: ['DEFAULT_ADMIN_ROLE', 'PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE'],
  TreasuryVault: ['DEFAULT_ADMIN_ROLE', 'ALLOCATOR_ROLE'],
  ProtocolRegistry: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE', 'REGISTRAR_ROLE'],
  RevenueCollector: ['DEFAULT_ADMIN_ROLE'],
  CapitalAllocationController: ['DEFAULT_ADMIN_ROLE', 'ALLOCATOR_ROLE', 'BUDGET_ROLE', 'PURCHASE_ROLE'],
  RewardReserve: ['DEFAULT_ADMIN_ROLE', 'RELEASER_ROLE'],
  RewardRootManager: ['DEFAULT_ADMIN_ROLE', 'CONFIRMER_ROLE', 'GUARDIAN_ROLE', 'PUBLISHER_ROLE'],
  PlaySeason: ['DEFAULT_ADMIN_ROLE', 'PRICE_ROLE'],
  PlayPriceAdapter: ['DEFAULT_ADMIN_ROLE'],
  HouseRegistry: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE', 'REGISTRAR_ROLE'],
  SeatController: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE', 'SALE_ROLE'],
  GenesisSale: ['DEFAULT_ADMIN_ROLE'],
  POLManager: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE'],
  SeatPowerController: ['DEFAULT_ADMIN_ROLE'],
  PartnerDistributionManager: ['DEFAULT_ADMIN_ROLE', 'CONFIRMER_ROLE', 'GUARDIAN_ROLE', 'PUBLISHER_ROLE'],
  GrowthBudgetGovernor: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE'],
  NAVRegistry: ['DEFAULT_ADMIN_ROLE', 'CONFIRMER_ROLE', 'GUARDIAN_ROLE', 'PUBLISHER_ROLE'],
  CapitalAllocationPolicy: ['DEFAULT_ADMIN_ROLE', 'BUDGET_ROLE', 'EXECUTOR_ROLE'],
  BuybackExecutor: ['DEFAULT_ADMIN_ROLE', 'EXECUTOR_ROLE', 'GUARDIAN_ROLE'],
  StrategyManager: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE', 'STRATEGIST_ROLE'],
  IssuanceController: ['DEFAULT_ADMIN_ROLE', 'BOND_ROLE', 'GUARDIAN_ROLE'],
  BondDepository: ['DEFAULT_ADMIN_ROLE', 'GUARDIAN_ROLE', 'PROGRAM_ROLE', 'QUOTER_ROLE'],
  UniswapV3BuybackVenue: ['DEFAULT_ADMIN_ROLE', 'REPORTER_ROLE'],
});

/** `when`: a call made only when it returns true, such as a grant to a key only a test network names. */
type CallDef = Readonly<{ stage: PlanStage; target: string; functionName: string; args: (c: Ctx) => readonly unknown[]; why: string; key?: string; when?: (c: Ctx) => boolean }>;

/** `holderName` names the grantee in the call's key, so two grants of one role on one contract stay two entries. */
const grant = (stage: PlanStage, target: string, role: string, holderName: string, holder: (c: Ctx) => Address, why: string): CallDef =>
  ({ stage, target, functionName: 'grantRole', args: c => [roleId(role), holder(c)], why, key: `${target}.${role}.${holderName}` });

const DEPLOYER_CALLS: readonly CallDef[] = Object.freeze([
  { stage: 'k1', target: 'allocator', functionName: 'distribute', args: () => [], why: 'pays every genesis line, once; permissionless because the table was frozen in the token’s constructor' },
  { stage: 'dailypot', target: 'playAllocation', functionName: 'distribute', args: () => [], why: 'pays every $PLAY line, once; permissionless for the same reason' },
  { stage: 'k2', target: 'charter', functionName: 'setRegistry', args: c => [c.at('houses')], why: 'names the only issuer of Charters; only the deploying account may, once' },
  { stage: 'k2', target: 'marketVault', functionName: 'setManager', args: c => [c.at('polManager')], why: 'names the only instructor of the liquidity vault; only the deploying account may, once' },
]);

const GOVERNANCE_CALLS: readonly CallDef[] = Object.freeze([
  // K1
  grant('k1', 'treasury', 'ALLOCATOR_ROLE', 'controller', c => c.at('controller'), 'capital leaves the vault only through the budget ledger'),
  grant('k1', 'controller', 'ALLOCATOR_ROLE', 'rootManager', c => c.at('rootManager'), 'a reward root reserves against the ledger'),
  grant('k1', 'controller', 'ALLOCATOR_ROLE', 'cashAllocator', c => lower(c.p.governance.cashAllocator), 'commits treasury cash within the backed budget the Timelock sets; a commitment names the ledger version, so it cannot wait out a delay'),
  grant('k1', 'rewardReserve', 'RELEASER_ROLE', 'rootManager', c => c.at('rootManager'), 'a confirmed root releases from the reserve to its distributor'),
  grant('k1', 'rootManager', 'PUBLISHER_ROLE', 'publisher', c => lower(c.p.operators.publisher), 'the operator key proposes each epoch’s roots and never confirms them'),
  grant('k1', 'rootManager', 'CONFIRMER_ROLE', 'safe', c => lower(c.p.governance.safe), 'the Safe confirms after the challenge period'),
  { stage: 'k1', target: 'registry', functionName: 'setCollector', args: c => [c.at('collector')], why: 'points every receiver at the collector; once' },
  { stage: 'k1', target: 'collector', functionName: 'setQualified', args: c => [lower(c.p.assets.unit.address), true], why: 'only the settlement asset counts as revenue' },
  { stage: 'k1', target: 'controller', functionName: 'setInventoryTotal', args: c => [BigInt(line(c, 'reward-reserve').amountAtoms)], why: 'the reward inventory is the reward-reserve line of the genesis table' },
  ...(['App', 'Stake', 'Launch', 'LaunchApp'] as const).map((bucket, index): CallDef => ({
    stage: 'k1', target: 'controller', functionName: 'setBucketBudget', key: `controller.setBucketBudget.${bucket}`,
    args: c => [index, BigInt(line(c, 'reward-reserve').buckets![bucket])], why: `the ${bucket} sub-budget of the reward inventory, from the genesis table`,
  })),
  {
    stage: 'dailypot', target: 'registry', functionName: 'register',
    args: c => [lower(c.p.dailypot.registration.agreementHash), lower(c.p.dailypot.registration.revenueScopeHash), c.p.dailypot.registration.contributionRateBps, BigInt(c.p.dailypot.registration.termEnd), c.p.dailypot.registration.settlementPolicy],
    why: 'registers Dailypot as protocol 1; its receiver is the address the round contract was built to pay',
  },
  grant('dailypot', 'playSeason', 'PRICE_ROLE', 'playPriceAdapter', c => c.at('playPriceAdapter'), 'each round is priced by the adapter from the market, over its own window (v1.3 page 8)'),
  { ...grant('dailypot', 'playSeason', 'PRICE_ROLE', 'playPrice', c => lower(c.p.operators.playPrice as Address), 'a test network with no PLAY market prices rounds by a key; the parameter check refuses this key on the main network'), when: c => Boolean(c.p.operators.playPrice) },
  // K2
  grant('k2', 'seats', 'SALE_ROLE', 'sale', c => c.at('sale'), 'only the sale reserves, releases and commits seats'),
  grant('k2', 'houses', 'REGISTRAR_ROLE', 'sale', c => c.at('sale'), 'a House is registered by the sale that sold it a Seat'),
  { stage: 'k2', target: 'seats', functionName: 'setSeatPowerHook', args: c => [c.at('seatPower')], why: 'every change to an active seat checkpoints seat power first' },
  // K3
  grant('k3', 'partnerManager', 'PUBLISHER_ROLE', 'publisher', c => lower(c.p.operators.publisher), 'the operator key proposes and funds distributions'),
  grant('k3', 'partnerManager', 'CONFIRMER_ROLE', 'safe', c => lower(c.p.governance.safe), 'the Safe confirms after review'),
  grant('k3', 'nav', 'PUBLISHER_ROLE', 'publisher', c => lower(c.p.operators.publisher), 'the operator key proposes NAV snapshots'),
  grant('k3', 'nav', 'CONFIRMER_ROLE', 'safe', c => lower(c.p.governance.safe), 'the Safe confirms after the challenge period'),
  grant('k3', 'capitalPolicy', 'BUDGET_ROLE', 'timelock', c => c.at('timelock'), 'period policies and budgets are Timelock decisions'),
  grant('k3', 'capitalPolicy', 'EXECUTOR_ROLE', 'buyback', c => c.at('buyback'), 'only the executor draws a period’s budget'),
  grant('k3', 'controller', 'PURCHASE_ROLE', 'buyback', c => c.at('buyback'), '$POT bought for partners counts against the month’s reward commitment cap, in the purchase’s own transaction (V0.4 p20)'),
  grant('k3', 'buyback', 'EXECUTOR_ROLE', 'buybackExecutor', c => lower(c.p.operators.buybackExecutor), 'the operator key executes batches inside the limits'),
  grant('k3', 'buyback', 'GUARDIAN_ROLE', 'guardian', c => c.at('guardian'), 'the Guardian can stop new buybacks'),
  { stage: 'k3', target: 'buyback', functionName: 'setVenue', args: c => [c.at('buybackVenue'), true], why: 'names the one venue batches are bought on: the executor key picks the batch, never the market' },
  grant('k3', 'buybackVenue', 'REPORTER_ROLE', 'volumeReporter', c => lower(c.p.operators.volumeReporter), 'the operator key publishes each period’s traded volume, with the swap events it was summed from'),
  // K4
  grant('k4', 'strategy', 'STRATEGIST_ROLE', 'strategist', c => lower(c.p.operators.strategist), 'enters positions inside the quota'),
  grant('k4', 'strategy', 'GUARDIAN_ROLE', 'guardian', c => c.at('guardian'), 'the Guardian can stop new risk and can always exit'),
  // K5
  { stage: 'k5', target: 'pot', functionName: 'setIssuanceController', args: c => [c.at('issuance')], why: 'names the single contract allowed to mint, once and for ever' },
  grant('k5', 'issuance', 'BOND_ROLE', 'bonds', c => c.at('bonds'), 'only the depository reserves and mints against a commitment'),
  grant('k5', 'issuance', 'GUARDIAN_ROLE', 'guardian', c => c.at('guardian'), 'the Guardian can pause new issuance'),
  grant('k5', 'bonds', 'PROGRAM_ROLE', 'safe', c => lower(c.p.governance.safe), 'bond programs are opened by the Safe'),
  grant('k5', 'bonds', 'QUOTER_ROLE', 'bondQuoter', c => c.at('bondQuoter'), 'quotes come from the oracle through the quoter contract; no key can type one in'),
  grant('k5', 'bonds', 'GUARDIAN_ROLE', 'guardian', c => c.at('guardian'), 'the Guardian can stop selling'),
]);

function line(c: Ctx, id: string) {
  const found = c.genesis!.lines.find(item => item.id === id);
  if (!found) throw new PlanError(`the genesis table has no ${id} line`);
  return found;
}

/** Vault names of the genesis table and the plan key whose address receives each line at TGE. */
const LINE_RECIPIENT: Readonly<Record<string, string>> = Object.freeze({
  SalePOTReserve: 'saleLineEscrow', MarketLiquidityVault: 'polLineEscrow', RewardReserve: 'rewardReserve',
  TeamVesting: 'teamVesting', EcosystemVesting: 'ecosystemVesting', TreasuryVault: 'treasury',
});

export type PlanInputs = Readonly<{
  params: unknown;
  deployer: string;
  startNonce: number;
  /** Addresses from earlier runs (the `addresses` of their plans), for a later stage deployed on its own. */
  existing?: Readonly<Record<string, string>>;
}>;

/** Builds the plan, or throws a PlanError naming exactly what is missing or inconsistent. */
export function buildPlan(inputs: PlanInputs): Plan {
  const checked = checkParams(inputs.params);
  if (!checked.ok) throw new PlanError(`the parameters do not pass their check:\n- ${checked.errors.join('\n- ')}`);
  const p = checked.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(inputs.deployer)) throw new PlanError('the deployer is not an address');
  if (!Number.isSafeInteger(inputs.startNonce) || inputs.startNonce < 0) throw new PlanError('the start nonce is not a non-negative integer');
  const deployer = lower(inputs.deployer);
  const selected: PlanStage[] = [...(p.governance.timelock.deploy ? (['governance'] as const) : []), ...STAGES.filter(stage => p.stages.includes(stage))];

  const addresses: Record<string, Address> = {};
  for (const [key, value] of Object.entries(inputs.existing ?? {})) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new PlanError(`existing.${key} is not an address`);
    addresses[key] = lower(value);
  }
  addresses.guardian = lower(p.governance.guardian);
  addresses.safe = lower(p.governance.safe);
  // Outside contracts the operator and the pages also need, carried in the manifest so nothing re-types them.
  for (const [key, value] of [['unit', p.assets.unit?.address], ['weth', p.assets.weth], ['positionManager', p.assets.positionManager], ['v3Factory', p.venues?.factory], ['swapRouter', p.venues?.router]] as const) {
    if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) addresses[key] = lower(value);
  }
  if (!p.governance.timelock.deploy) addresses.timelock = lower(p.governance.timelock.address!);

  // Pass 1: every deployment of the selected stages gets the next nonce, and every child its parent's.
  const defs = DEFS.filter(def => selected.includes(def.stage));
  defs.forEach((def, index) => {
    if (addresses[def.key] && !(inputs.existing ?? {})[def.key]) throw new PlanError(`"${def.key}" is both given and deployed`);
    if ((inputs.existing ?? {})[def.key]) throw new PlanError(`"${def.key}" already exists (from an earlier run) and would be deployed again`);
    const address = predict(deployer, inputs.startNonce + index);
    addresses[def.key] = address;
    (def.children ?? []).forEach((child, childIndex) => { addresses[child.key] = predict(address, childIndex + 1); });
  });
  // Dailypot is the registry's first registration, so its receiver is the registry's first creation.
  if (selected.includes('dailypot')) addresses.dailypotReceiver = predict(addresses.registry, 1);

  const at = (key: string): Address => {
    const found = addresses[key];
    if (!found) throw new PlanError(`the plan needs "${key}", which is neither deployed in this run nor given from an earlier one`);
    return found;
  };

  let genesis: GenesisCheck | null = null;
  let table: Plan['genesis'] = null;
  if (selected.includes('k1')) {
    genesis = checkGenesisTable(p.pot.genesisTable);
    if (!genesis.ok) throw new PlanError(`the genesis table does not pass its checks: ${genesis.checks.filter(item => !item.ok).map(item => item.name).join(', ')}`);
    const vaults: Record<string, string> = {};
    for (const [vault, key] of Object.entries(LINE_RECIPIENT)) vaults[vault] = at(key);
    const hashed = genesisTableHash(genesis, vaults);
    table = Object.freeze({
      lines: Object.freeze(genesis.lines.map((item, index) => Object.freeze({ id: item.id, vault: item.vault, to: lower(hashed.lines[index].to), amount: hashed.lines[index].amount }))),
      tableHash: hashed.tableHash as Hex,
    });
  }
  if (selected.includes('k2')) {
    // The sale principal line has to be exactly what the genesis seats need at K, or the reserve cannot cover them.
    const source = genesis ?? (p.pot.genesisTable ? checkGenesisTable(p.pot.genesisTable) : null);
    if (source?.ok) {
      const principal = BigInt(source.lines.find(item => item.id === 'sale-principal')?.amountAtoms ?? '0');
      const needed = BigInt(p.seats.potPerSeat) * BigInt(source.seat.genesisSeats);
      if (principal !== needed) throw new PlanError(`seats.potPerSeat × genesis seats (${needed}) is not the sale principal line (${principal})`);
    }
  }
  const ctx: Ctx = { p, at, genesis, table };

  // Pass 2: arguments, now that every address is known.
  const deployments: Deployment[] = defs.map((def, index) => Object.freeze({
    key: def.key, artifact: def.artifact, source: def.source, stage: def.stage, nonce: inputs.startNonce + index, address: at(def.key),
    args: Object.freeze(def.args(ctx)),
    children: Object.freeze((def.children ?? []).map(child => Object.freeze({ ...child, address: at(child.key) }))),
    why: def.why,
  }));
  const artifactOf = (key: string): string => {
    const own = DEFS.find(def => def.key === key);
    if (own) return own.artifact;
    for (const def of DEFS) for (const child of def.children ?? []) if (child.key === key) return child.artifact;
    throw new PlanError(`no contract is called "${key}"`);
  };
  const toCall = (def: CallDef): Call => Object.freeze({
    key: def.key ?? `${def.target}.${def.functionName}`, stage: def.stage, target: def.target, to: at(def.target), artifact: artifactOf(def.target),
    functionName: def.functionName, args: Object.freeze(def.args(ctx)), why: def.why,
  });
  const deployerCalls = DEPLOYER_CALLS.filter(def => selected.includes(def.stage)).map(toCall);
  const governanceCalls = GOVERNANCE_CALLS.filter(def => selected.includes(def.stage) && (!def.when || def.when(ctx))).map(toCall);

  // The exact role table after the batch: constructor grants plus the batch's grants, nothing else.
  const roles: RoleExpectation[] = [];
  for (const d of deployments) {
    const declared = DECLARED_ROLES[d.artifact];
    if (!declared) continue;
    for (const role of declared) {
      const holders = new Set<Address>();
      if (d.artifact === 'PlatformTimelock') {
        if (role === 'DEFAULT_ADMIN_ROLE') holders.add(d.address);
        if (role === 'PROPOSER_ROLE' || role === 'CANCELLER_ROLE') holders.add(at('safe'));
        if (role === 'EXECUTOR_ROLE') holders.add(p.governance.timelock.executorsOpen ? ZERO : at('safe'));
      }
      for (const [granted, who] of CONSTRUCTOR_GRANTS[d.artifact] ?? []) if (granted === role) holders.add(at(who));
      for (const call of governanceCalls) if (call.target === d.key && call.functionName === 'grantRole' && call.args[0] === roleId(role)) holders.add(call.args[1] as Address);
      roles.push(Object.freeze({ key: d.key, artifact: d.artifact, to: d.address, role, roleId: roleId(role), holders: Object.freeze([...holders].sort()) }));
    }
  }

  const checks: StateCheck[] = [];
  const check = (key: string, functionName: string, args: readonly unknown[], expect: unknown, why: string) => {
    if (!addresses[key]) return;
    checks.push(Object.freeze({ key, artifact: artifactOf(key), to: at(key), functionName, args: Object.freeze(args), expect, why }));
  };
  for (const d of deployments) for (const child of d.children) check(d.key, child.getter, [], child.address, `${d.key} created ${child.key} at the predicted address`);
  if (selected.includes('k1')) {
    check('epochs', 'T0', [], BigInt(p.calendar.t0), 'the calendar starts at T0');
    check('epochs', 'EPOCH_LENGTH', [], BigInt(p.calendar.epochLengthSeconds), 'the epoch length');
    check('pot', 'ADMIN', [], at('timelock'), 'the token’s one-time administrator is the Timelock');
    check('saleLineEscrow', 'ADMIN', [], at('timelock'), 'only the Timelock forwards the sale principal line');
    check('polLineEscrow', 'ADMIN', [], at('timelock'), 'only the Timelock forwards the liquidity line');
    check('allocator', 'distributed', [], true, 'every genesis line has been paid');
    check('registry', 'collector', [], at('collector'), 'receivers forward to the collector');
    check('collector', 'qualified', [lower(p.assets.unit.address)], true, 'the settlement asset is qualified revenue');
    check('controller', 'inventoryTotal', [], BigInt(line(ctx, 'reward-reserve').amountAtoms), 'the reward inventory');
  }
  if (selected.includes('dailypot')) {
    check('rounds', 'PROTOCOL', [], at('dailypotReceiver'), 'the protocol share goes to Dailypot’s receiver');
    check('rounds', 'TOKEN', [], lower(p.assets.unit.address), 'tickets are paid in the settlement asset');
    check('playSeason', 'PLAY', [], at('play'), 'the season pays the token the allocation created');
    check('playPriceAdapter', 'SEASON', [], at('playSeason'), 'the adapter prices this season');
    check('playPriceAdapter', 'READER', [], at('playPriceReader'), 'through the deployed reader');
    check('playPriceAdapter', 'PLAY', [], at('play'), 'and this token');
    check('playPriceAdapter', 'UNIT', [], lower(p.assets.unit.address), 'in the settlement asset the tickets are paid in');
    check('playAllocation', 'distributed', [], true, 'every $PLAY line has been paid');
  }
  if (selected.includes('k2')) {
    check('charter', 'registry', [], at('houses'), 'only the House registry issues Charters');
    check('marketVault', 'manager', [], at('polManager'), 'only the POL manager instructs the liquidity vault');
    check('seats', 'seatPowerHook', [], at('seatPower'), 'seat changes checkpoint seat power');
  }
  if (selected.includes('k3')) {
    check('potOracle', 'POT', [], at('pot'), 'the oracle prices the platform’s own token');
    check('potOracle', 'WETH', [], lower(p.assets.weth), 'against WETH');
    check('potOracle', 'FEE', [], p.venues.potPoolFee, 'in the pool tier the pool terms name');
    check('potOracle', 'ETH_USD', [], lower(p.venues.ethUsdFeed), 'converted with Chainlink ETH/USD');
    check('potOracle', 'UNIT_DECIMALS', [], p.assets.unit.decimals, 'into atoms of the settlement asset');
    check('buybackVenue', 'EXECUTOR', [], at('buyback'), 'only the executor buys on the venue');
    check('buybackVenue', 'ORACLE', [], at('potOracle'), 'the venue observes through the oracle');
    check('buybackVenue', 'POL', [], at('polManager'), 'the internal fee is measured on the protocol’s own position');
    check('buybackVenue', 'path', [], buybackPath(ctx), 'settlement → WETH → $POT, ending in the oracle’s pool');
    check('buyback', 'approvedVenue', [at('buybackVenue')], true, 'the executor buys on the deployed venue and on no venue a key chose');
    check('buyback', 'LEDGER', [], at('controller'), '$POT bought for partners counts against the budget ledger’s monthly cap');
  }
  if (selected.includes('k5')) {
    check('pot', 'issuanceController', [], at('issuance'), 'the single mint entrance');
    check('bondQuoter', 'BONDS', [], at('bonds'), 'the quoter serves this depository');
    check('bondQuoter', 'ORACLE', [], at('potOracle'), 'from the platform’s oracle');
    check('bondQuoter', 'WINDOW', [], p.venues.bonds.windowSeconds, 'over at least thirty days');
  }

  const salt = keccak256(encodeAbiParameters(
    [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'string' }],
    ['playpot-platform-deploy', BigInt(p.network.chainId), deployer, BigInt(inputs.startNonce), selected.join(',')],
  ));
  return Object.freeze({
    chainId: p.network.chainId, label: p.label, stages: Object.freeze(selected), deployer, startNonce: inputs.startNonce,
    deployments: Object.freeze(deployments), addresses: Object.freeze({ ...addresses }), deployerCalls: Object.freeze(deployerCalls),
    governanceCalls: Object.freeze(governanceCalls), roles: Object.freeze(roles), checks: Object.freeze(checks), salt, genesis: table,
  });
}

/** JSON-safe copy (bigints as decimal strings), for the state file and the evidence. */
export function serializePlan(plan: Plan): unknown {
  return JSON.parse(JSON.stringify(plan, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
}

/** A fingerprint of the plan, so a resumed run can refuse to continue a different one. */
export function planHash(plan: Plan): Hex {
  return keccak256(stringToHex(JSON.stringify(serializePlan(plan))));
}
