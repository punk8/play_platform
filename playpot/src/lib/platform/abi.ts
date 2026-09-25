import { parseAbi } from 'viem';

/** The events the platform ledger is built from, exactly as the contracts in x402/src/platform emit them. */
export const platformEventAbi = parseAbi([
  'event ProtocolRegistered(uint256 indexed protocolId, address indexed receiver)',
  'event ProtocolConfigured(uint256 indexed protocolId, uint32 indexed configVersion, bytes32 agreementHash, bytes32 revenueScopeHash, uint16 contributionRateBps, uint64 termEnd, uint8 settlementPolicy)',
  'event RevenueContributed(uint256 indexed protocolId, address indexed asset, uint256 amount, uint64 indexed epochId)',
  'event MonthCheckpointed(uint64 indexed monthId, uint256 completeSupply)',
  'event CapitalCommitted(uint256 indexed id, uint8 indexed bucket, uint256 indexed protocolId, uint64 epochId, uint64 monthId, uint256 amount, uint64 version)',
  'event ReservationReleased(uint256 indexed id, uint64 version)',
  'event ReservationConfirmed(uint256 indexed id, uint64 version)',
  'event Released(uint256 indexed reservationId, address indexed to, uint256 amount, address indexed by)',
  'event RewardRootProposed(uint256 indexed rootId, uint64 indexed epochId, uint256 indexed protocolId, uint8 bucket, uint256 reservationId, bytes32 merkleRoot, uint256 total, uint64 challengeDeadline)',
  'event RewardRootVoided(uint256 indexed rootId, address indexed by)',
  'event RewardRootConfirmed(uint256 indexed rootId, uint256 indexed reservationId, uint256 total, uint64 confirmedAt)',
  'event RootFunded(uint256 indexed rootId, uint256 amount)',
  'event RewardClaimed(uint256 indexed rootId, uint256 indexed allocationId, address indexed beneficiary, address recipient, uint256 trancheId, uint256 amount)',
  'event Withdrawn(address indexed asset, address indexed to, uint256 amount, address indexed by)',
  // Rollpot round contract (x402/src/RollpotRounds.sol), indexed with the platform when its address is configured.
  'event TicketsBought(uint256 indexed roundId, address indexed buyer, uint256 firstTicket, uint256 count, uint256 amount)',
  'event Sponsored(uint256 indexed roundId, address indexed sponsor, uint256 amount)',
  'event RoundFrozen(uint256 indexed roundId, uint256 totalTickets, bytes32 ticketSetDigest, uint64 targetRound)',
  'event RoundEmpty(uint256 indexed roundId)',
  'event RoundSettled(uint256 indexed roundId, uint256 ticketNumber, address indexed winner, uint256 jackpot)',
  'event RoundUnmappable(uint256 indexed roundId)',
  'event JackpotClaimed(uint256 indexed roundId, address indexed winner, uint256 amount)',
  'event SharePaid(uint8 indexed bucket, address indexed recipient, uint256 amount)',
]);

export type PlatformEventName = (typeof platformEventAbi)[number]['name'];

/** Which contract legitimately emits each event; a matching name from another address is not ledger data. */
export const EVENT_CONTRACT: Readonly<Record<PlatformEventName, PlatformContract>> = Object.freeze({
  ProtocolRegistered: 'registry',
  ProtocolConfigured: 'registry',
  RevenueContributed: 'collector',
  MonthCheckpointed: 'controller',
  CapitalCommitted: 'controller',
  ReservationReleased: 'controller',
  ReservationConfirmed: 'controller',
  Released: 'reserve',
  RewardRootProposed: 'manager',
  RewardRootVoided: 'manager',
  RewardRootConfirmed: 'manager',
  RootFunded: 'distributor',
  RewardClaimed: 'distributor',
  Withdrawn: 'vault',
  TicketsBought: 'rounds',
  Sponsored: 'rounds',
  RoundFrozen: 'rounds',
  RoundEmpty: 'rounds',
  RoundSettled: 'rounds',
  RoundUnmappable: 'rounds',
  JackpotClaimed: 'rounds',
  SharePaid: 'rounds',
});

export const PLATFORM_CONTRACTS = ['registry', 'collector', 'vault', 'controller', 'reserve', 'manager', 'distributor'] as const;
/** The dApp contracts the same indexer decodes when their address is configured; `rounds` is RollpotRounds. */
export const DAPP_CONTRACTS = ['rounds'] as const;

/**
 * Stages 2 to 5: each contract the indexer records when its address is configured, with the events it emits, exactly
 * as `x402/out` compiles them (`tests/platform-stage-events.test.mjs` holds the two together). They are decoded
 * against their own contract's list, never a shared one: two contracts here emit an event of the same name with
 * different fields (`ReservationReleased` on the seat ledger and on the capital controller; `RootFunded` on the
 * partner distributor and on the reward distributor), and a name alone would let one be read as the other.
 */
export const STAGE_EVENTS = Object.freeze({
  sale: parseAbi([
    'event TermsFrozen(bytes32 indexed termsHash, uint256 seatsForSale, uint256 priceWeiPerSeat, bytes32 eligibilityRoot)',
    'event Subscribed(uint256 indexed allocationId, address indexed subscriber, uint256 seats, uint256 paid)',
    'event Settled(uint256 seatsSold, uint256 accepted)',
    'event Refunded(uint256 indexed allocationId, address indexed subscriber, uint256 amount)',
  ]),
  seats: parseAbi([
    'event SeatsReserved(uint256 seats, uint256 reservedOpen)',
    'event ReservationReleased(uint256 seats, uint256 reservedOpen)',
    'event SeatsCommitted(uint256 seats, uint256 committedUnclaimed, uint256 potAmount)',
    'event PositionCreated(uint256 indexed positionId, uint256 indexed houseId, uint256 seats, uint256 principal, uint64 activateAt)',
    'event PositionActivated(uint256 indexed positionId, uint64 activatedAt, uint64 minLockEnd)',
    'event ExitRequested(uint256 indexed positionId, uint256 seats, uint64 exitReadyAt)',
    'event PrincipalWithdrawn(uint256 indexed positionId, address indexed to, uint256 seats, uint256 amount)',
    'event UnsoldSalePOTReleased(address indexed to, uint256 amount)',
  ]),
  houses: parseAbi(['event HouseRegistered(uint256 indexed houseId, address indexed owner, uint32 indexed manifestVersion, bool founding)']),
  polManager: parseAbi([
    'event PoolTermsFrozen(bytes32 indexed termsHash, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper)',
    'event PoolReady(address indexed pool, uint160 sqrtPriceX96, uint16 observationCardinalityNext)',
    'event PositionOpened(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
    'event LiquidityIncreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
    'event LiquidityDecreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
    'event FeesCollected(uint256 indexed tokenId, uint256 amount0, uint256 amount1)',
    'event PositionMigrated(uint256 indexed tokenId, address indexed to)',
  ]),
  partnerManager: parseAbi([
    'event DistributionProposed(uint256 indexed rootId, uint64 indexed epochId, bytes32 merkleRoot, uint256 leafCount, address proposer)',
    'event DistributionLine(uint256 indexed rootId, address indexed asset, uint256 declaredTotal, uint256 leafTotal, uint256 remainder)',
    'event DistributionFunded(uint256 indexed rootId, uint64 reviewDeadline)',
    'event RemainderLeft(uint256 indexed rootId, address indexed asset, uint256 amount)',
    'event DistributionVoided(uint256 indexed rootId, address indexed by)',
    'event DistributionConfirmed(uint256 indexed rootId, uint64 confirmedAt)',
    'event ScheduleRegistered(uint256 indexed scheduleId, uint64[] delays)',
  ]),
  partnerDistributor: parseAbi([
    'event RootFunded(uint256 indexed rootId, address indexed asset, uint256 amount)',
    'event RootRefunded(uint256 indexed rootId, address indexed asset, uint256 amount, address to)',
    'event DistributionClaimed(uint256 indexed rootId, uint256 indexed allocationId, address indexed beneficiary, address recipient, address asset, uint256 trancheId, uint256 amount)',
  ]),
  buyback: parseAbi([
    'event LimitsSet((uint256,uint256,uint16,uint16,uint64) limits)',
    'event PausedSet(bool paused, address indexed by)',
    'event Bought(uint64 indexed periodId, uint8 indexed destination, address indexed venue, uint256 spent, uint256 potOut, uint256 referencePrice, bool protocolOwnedPool)',
    'event PermanentlyBurned(uint64 indexed periodId, uint256 amount, uint256 maxSupplyEffectiveAfter)',
    'event RestockedRewards(uint64 indexed periodId, uint256 amount)',
    'event AllocatedToLiquidity(uint64 indexed periodId, uint256 amount)',
    'event DeliveredToPartners(uint64 indexed periodId, uint256 amount)',
    'event InternalFeeRebateRecorded(uint64 indexed periodId, address indexed venue, uint256 amount)',
  ]),
  capitalPolicy: parseAbi([
    'event PolicySet(uint64 indexed periodId, uint256 buybackBudget, uint256 partnerBudget, uint16 carryOverBps)',
    'event PeriodOpened(uint64 indexed periodId, uint256 available, uint256 buybackBudget, uint256 partnerBudget, uint256 carriedIn)',
    'event PeriodClosed(uint64 indexed periodId, uint256 unspent, uint256 carriedOut)',
    'event Drawn(uint64 indexed periodId, bool partner, uint256 amount)',
  ]),
  nav: parseAbi([
    'event NAVProposed(uint256 indexed id, uint64 indexed epochId, uint256 netAssets, uint256 completeSupply, uint256 backingPerPot)',
    'event NAVVoided(uint256 indexed id, address indexed by)',
    'event NAVConfirmed(uint256 indexed id, uint256 backingPerPot, uint64 confirmedAt)',
  ]),
  issuance: parseAbi([
    'event LimitsSet((uint16,uint16,uint16,uint16,uint64,uint256) limits)',
    'event GuardInitialised(uint256 guard)',
    'event GuardRaised(uint256 from, uint256 to)',
    'event IssuingPausedSet(bool paused, address indexed by)',
    'event MonthOpened(uint64 indexed monthId, uint256 openingCompleteSupply, uint256 cap)',
    'event Committed(uint256 indexed id, uint64 indexed monthId, address indexed beneficiary, uint256 amount, uint256 backingBefore, uint256 backingAfter, bool improved)',
    'event Minted(uint256 indexed id, address indexed to, uint256 amount, uint256 mintedOfCommitment)',
    'event CommitmentReleasedEvent(uint256 indexed id, uint256 amount, address indexed by)',
  ]),
  bonds: parseAbi([
    'event ProgramOpened(uint64 indexed id, address indexed asset, uint16 discountBps, uint64 vestingSeconds, uint256 capacity)',
    'event ProgramClosedEvent(uint64 indexed id, address indexed by)',
    'event QuoteSet(uint64 indexed programId, uint256 referencePrice, uint256 assetPrice, uint64 expiresAt)',
    'event SellingPausedSet(bool paused, address indexed by)',
    'event Purchased(uint256 indexed positionId, uint64 indexed programId, address indexed buyer, uint256 assetIn, uint256 valueIn, uint256 bondPrice, uint256 potCommitted, uint256 commitmentId)',
    'event Claimed(uint256 indexed positionId, address indexed owner, uint256 amount, uint256 claimedTotal)',
  ]),
  buybackVenue: parseAbi([
    'event VolumeReported(uint64 indexed periodId, uint256 volume, uint64 asOf, bytes32 evidenceHash)',
    'event Filled(uint256 spent, uint256 potOut, uint256 internalFeeRebate, bool protocolOwned)',
  ]),
  potOracle: parseAbi([
    'event PoolResolved(address indexed pool)',
    'event Checkpointed(uint256 indexed index, uint32 timestamp, int56 tickCumulative, uint160 secondsPerLiquidityX128)',
  ]),
});
export type StageContract = keyof typeof STAGE_EVENTS;
export const STAGE_CONTRACTS = Object.freeze(Object.keys(STAGE_EVENTS)) as readonly StageContract[];
export type StageEventName = { [K in StageContract]: (typeof STAGE_EVENTS)[K][number]['name'] }[StageContract];
export type PlatformContract = (typeof PLATFORM_CONTRACTS)[number] | (typeof DAPP_CONTRACTS)[number] | StageContract;

export const BUCKET_NAMES = ['App', 'Stake', 'Launch', 'LaunchApp'] as const;

/** What the Distributions page calls and reads. */
export const distributorAbi = parseAbi([
  'function claim(uint256 rootId, uint256 allocationId, uint256 houseId, uint256 rawAmount, uint256 trancheId, bytes32[] proof)',
  'function isClaimed(uint256 rootId, uint256 trancheId, uint256 allocationId) view returns (bool)',
  'function liability() view returns (uint256)',
  'function funded(uint256 rootId) view returns (uint256)',
  'function claimed(uint256 rootId) view returns (uint256)',
]);

/** When a confirmed reward root's tranche opens: `confirmedAt` plus the delay of the schedule it was proposed with. */
export const rewardManagerAbi = parseAbi([
  'function trancheUnlockTime(uint256 rootId, uint256 trancheId) view returns (uint256)',
]);

/** Read-only views the snapshot takes at every indexed block. */
export const snapshotAbi = parseAbi([
  'function completeSupply() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function committedNotMinted() view returns (uint256)',
  'function maxSupplyEffective() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function balance() view returns (uint256)',
  'function liability() view returns (uint256)',
  'function EPOCHS() view returns (address)',
  'function currentEpoch() view returns (uint64)',
  'function monthlyCap(uint64 monthId) view returns (uint256)',
  'function monthlyRewardCommitted(uint64 monthId) view returns (uint256)',
  'function monthCheckpointed(uint64 monthId) view returns (bool)',
  'function MONTHLY_CAP_BPS() view returns (uint256)',
  'function bucketBudget(uint256 index) view returns (uint256)',
  'function bucketCommitted(uint256 index) view returns (uint256)',
  'function ledgerVersion() view returns (uint64)',
]);

/** RollpotRounds: what the Rollpot pages read and what the wallet calls. */
export const roundsAbi = parseAbi([
  'function TOKEN() view returns (address)',
  'function DECIMALS() view returns (uint8)',
  'function UNIT_PRICE() view returns (uint256)',
  'function T0() view returns (uint256)',
  'function PERIOD() view returns (uint256)',
  'function MARGIN_ROUNDS() view returns (uint64)',
  'function RANDOMNESS() view returns (address)',
  'function currentRoundId() view returns (uint256)',
  'function roundStart(uint256 roundId) view returns (uint256)',
  'function roundEnd(uint256 roundId) view returns (uint256)',
  'function getRound(uint256 roundId) view returns ((uint8 status, bool jackpotClaimed, address winner, uint64 targetRound, uint256 totalTickets, uint256 jackpot, bytes32 ticketSetDigest, uint256 winningTicket))',
  'function purchaseCount(uint256 roundId) view returns (uint256)',
  'function ownerOf(uint256 roundId, uint256 ticket) view returns (address)',
  'function previewSplit(uint256 amount) view returns (uint256 jackpot, uint256 community, uint256 channel, uint256 protocol)',
  'function buy(uint256 count)',
  'function sponsor(uint256 amount)',
  'function freeze(uint256 roundId)',
  'function settle(uint256 roundId)',
  'function claimJackpot(uint256 roundId)',
  'function payShare(uint8 bucket)',
]);

/** Rollpot's $PLAY season (x402/src/rollpot/PlaySeason.sol): what the pages read. Nothing here is written by a page. */
export const playSeasonAbi = parseAbi([
  'function PLAY() view returns (address)',
  'function PRICE_SCALE() view returns (uint256)',
  'function seasonId() view returns (uint256)',
  'function budget() view returns (uint256)',
  'function paid() view returns (uint256)',
  'function rewardBps() view returns (uint256)',
  'function roundStateOf(uint256 roundId) view returns ((uint8 phase, uint256 tallied, uint256 delivered, uint256 totalEligible, uint256 cap, uint256 quantity, uint256 committed, uint256 priceScaled))',
  'function eligibleOf(uint256 roundId, address wallet) view returns (uint256)',
]);

/** The buyback executor's running totals by destination (x402/src/platform/BuybackExecutor.sol). */
export const buybackAbi = parseAbi([
  'function burnedTotal() view returns (uint256)',
  'function restockedTotal() view returns (uint256)',
  'function liquidityTotal() view returns (uint256)',
  'function partnerDeliveredTotal() view returns (uint256)',
]);

/** The minimal ERC-20 surface the buy flow needs. */
export const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

/** The founding sale (x402/src/platform/GenesisSale.sol): what the page reads and what the wallet calls. */
export const saleAbi = parseAbi([
  'function state() view returns (uint8)',
  'function seatsSold() view returns (uint256)',
  'function allocationCount() view returns (uint256)',
  'function seatsOf(address subscriber) view returns (uint256)',
  'function terms() view returns ((uint256 priceWeiPerSeat, uint256 seatsForSale, uint256 softCapSeats, uint64 saleStart, uint64 saleEnd, uint64 settleBy, uint64 activationTime, bytes32 eligibilityRoot, bytes32 termsHash, (address to, uint16 bps)[4] uses))',
  'function allocationOf(uint256 allocationId) view returns ((address subscriber, uint256 seats, uint256 paid, bool claimed, bool refunded))',
  'function ESCROW() view returns (address)',
  'function subscribe(uint256 seats, uint256 maxSeats, bytes32[] proof) payable returns (uint256)',
  'function claim(uint256 allocationId) returns (uint256)',
  'function refund(uint256 allocationId)',
]);

/** The sale escrow: the four figures that must always balance. */
export const saleEscrowAbi = parseAbi([
  'function received() view returns (uint256)',
  'function accepted() view returns (uint256)',
  'function refundable() view returns (uint256)',
  'function refunded() view returns (uint256)',
]);

/** The seat ledger (SeatController): the cap, the parameters and a position. */
export const seatsAbi = parseAbi([
  'function POT_PER_SEAT() view returns (uint256)',
  'function SEAT_CAP() view returns (uint256)',
  'function MIN_LOCK() view returns (uint256)',
  'function EXIT_COOLDOWN() view returns (uint256)',
  'function reservedOpen() view returns (uint256)',
  'function committedUnclaimed() view returns (uint256)',
  'function everIssued() view returns (uint256)',
  'function positionCount() view returns (uint256)',
  'function VAULT() view returns (address)',
  'function RESERVE() view returns (address)',
  'function TOKEN() view returns (address)',
  'function eligibleSeats(uint256 positionId) view returns (uint256)',
  'function positionOf(uint256 positionId) view returns ((uint256 houseId, uint256 seats, uint256 unwithdrawnSeats, uint256 principal, uint256 exitingSeats, uint64 activateAt, uint64 activatedAt, uint64 minLockEnd, uint64 exitReadyAt, uint8 state))',
  'function activate(uint256 positionId)',
  'function requestExit(uint256 positionId, uint256 seats)',
  'function withdraw(uint256 positionId)',
]);

/** The House registry: one House per address. */
export const houseRegistryAbi = parseAbi([
  'function houseIdOf(address owner) view returns (uint256)',
  'function houseOf(uint256 houseId) view returns ((address owner, bytes32 rightsManifestHash, uint32 manifestVersion, bool founding, uint64 createdAt))',
]);

/** Seat power: what a House has earned, and per epoch. */
export const seatPowerAbi = parseAbi([
  'function housePower(uint256 houseId) view returns (uint256)',
  'function houseEpochPower(uint256 houseId, uint64 epochId) view returns (uint256)',
  'function epochPower(uint64 epochId) view returns (uint256)',
  'function eligibilityVersion() view returns (uint32)',
  'function poke(uint256 positionId)',
]);

/** K3-1: the operating distribution's root lifecycle. */
export const partnerManagerAbi = parseAbi([
  'function rootCount() view returns (uint256)',
  'function rootOf(uint256 rootId) view returns ((uint256 chainId, uint64 epochId, bytes32 merkleRoot, bytes32 snapshotHash, bytes32 calculationVersion, bytes32 rightsVersion, bytes32 eligibilityVersion, bytes32 assetTotalsHash, uint256 leafCount, uint256 scheduleId, uint64 reviewDeadline, uint64 proposedAt, uint64 fundedAt, uint64 confirmedAt, address proposer, uint8 status))',
  'function assetsOf(uint256 rootId) view returns (address[])',
  'function lineOf(uint256 rootId, address asset) view returns ((uint256 declaredTotal, uint256 leafTotal, uint256 remainder))',
  'function trancheUnlockTime(uint256 rootId, uint256 trancheId) view returns (uint256)',
  'function DISTRIBUTOR() view returns (address)',
]);

/** K3-1: the funded assets and the claim bitmaps. */
export const partnerDistributorAbi = parseAbi([
  'function funded(uint256 rootId, address asset) view returns (uint256)',
  'function claimed(uint256 rootId, address asset) view returns (uint256)',
  'function outstanding(uint256 rootId, address asset) view returns (uint256)',
  'function isClaimed(uint256 rootId, uint256 trancheId, uint256 allocationId) view returns (bool)',
  'function claim(uint256 rootId, uint256 allocationId, uint256 houseId, address asset, uint256 amount, uint256 trancheId, bytes32[] proof)',
]);

/** K3-3: growth rounds, votes and grants. */
export const growthAbi = parseAbi([
  'function roundCount() view returns (uint256)',
  'function roundOf(uint256 roundId) view returns ((address asset, uint256 budget, uint64 weightEpochId, uint256 totalWeight, uint64 votingStart, uint64 votingEnd, uint16 quorumBps, uint16 projectCapBps, bytes32 termsHash, uint256 projectCount, uint256 votesCast, uint256 awarded, uint256 retained, uint64 decidedAt, uint8 status))',
  'function projectOf(uint256 roundId, uint256 projectId) view returns ((address recipient, uint256 votes, uint256 award, uint256 released, bool cancelled))',
  'function milestonesOf(uint256 roundId, uint256 projectId) view returns (uint16[])',
  'function milestoneConfirmed(uint256 roundId, uint256 projectId, uint256 index) view returns (bool)',
  'function relatedHouse(uint256 roundId, uint256 projectId, uint256 houseId) view returns (bool)',
  'function weightCast(uint256 roundId, uint256 houseId) view returns (uint256)',
  'function votedFor(uint256 roundId, uint256 houseId, uint256 projectId) view returns (uint256)',
  'function vote(uint256 roundId, uint256 houseId, uint256[] projectIds, uint256[] weights)',
]);

/** K5-2's depository, read-only: the programs, the quote each is priced from, and a wallet's positions. */
export const bondAbi = parseAbi([
  'function programCount() view returns (uint64)',
  'function positionCount() view returns (uint256)',
  'function sellingPaused() view returns (bool)',
  'function programOf(uint64 id) view returns ((address asset, uint8 assetDecimals, uint16 discountBps, uint64 vestingSeconds, uint256 capacity, uint256 sold, uint64 opensAt, uint64 closesAt, bool exists, bool closed))',
  'function quoteOf(uint64 id) view returns ((uint256 referencePrice, uint256 assetPrice, uint64 observationWindow, uint64 expiresAt, bytes32 evidenceHash))',
  'function positionOf(uint256 id) view returns ((uint64 programId, address owner, uint256 assetIn, uint256 potCommitted, uint256 claimed, uint64 start, uint64 end, uint256 commitmentId))',
  'function vestedOf(uint256 id) view returns (uint256)',
  'function claimableOf(uint256 id) view returns (uint256)',
]);

/**
 * The depository's two wallet actions. They are kept out of `bondAbi`, which the Bond page reads with and which
 * holds views only; the bond panel is the one place that imports these, and it sends them only with `actions` on.
 */
export const bondWriteAbi = parseAbi([
  'function purchase(uint64 programId, uint256 assetAmount, uint256 minPotOut) returns (uint256 positionId)',
  'function claim(uint256 id) returns (uint256 amount)',
]);

/** K5-1's controller, read-only: the guard a bond is measured against and the month it is charged to. */
export const issuanceAbi = parseAbi([
  'function bGuard() view returns (uint256)',
  'function guardSet() view returns (bool)',
  'function issuingPaused() view returns (bool)',
  'function base() view returns (uint256)',
  'function monthlyCap(uint64 monthId) view returns (uint256)',
  'function monthCommitted(uint64 monthId) view returns (uint256)',
  'function POT() view returns (address)',
  'function bondFloor(uint256 referencePrice, uint16 discountBps, uint256 b) view returns (uint256)',
]);

/** The controller's backing formula, `b = assets / supply` at its scale; pure, so a purchase preview can apply it. */
export const issuanceMathAbi = parseAbi(['function backing(uint256 assets, uint256 supply) pure returns (uint256)']);

/** The one supply figure a bond quote is measured against. */
export const potSupplyAbi = parseAbi(['function completeSupply() view returns (uint256)']);
