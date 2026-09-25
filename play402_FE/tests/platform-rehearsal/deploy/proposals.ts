/**
 * Governance proposals for the decisions that come after deployment: sale terms, pool terms, limits, budgets,
 * guards, seasons, schedules. Each is a named action with a strict input, turned into the calls the Timelock (or,
 * for roles the Safe holds itself, the Safe) will make — and into the file the Safe's signers import.
 *
 * Nothing here decides a value. An action refuses an input that cannot be right (use shares that do not add up to
 * 100%, a sale that ends before it starts, a guard of zero), and otherwise encodes exactly what it is given.
 *
 * Pure.
 */
import { encodeAbiParameters, keccak256, stringToHex, type Hex } from 'viem';
import type { Address } from './params';

export type ProposalCall = Readonly<{ target: string; to: Address; artifact: string; functionName: string; args: readonly unknown[] }>;

export type Proposal = Readonly<{
  action: string;
  /** `timelock`: the Safe schedules, anyone executes after the delay. `safe`: the Safe calls directly, with its own role. */
  route: 'timelock' | 'safe';
  why: string;
  calls: readonly ProposalCall[];
  salt: Hex;
}>;

export class ProposalError extends Error {}

type Input = Record<string, unknown>;

/**
 * What the deployment fixed that a later decision has to agree with, as the manifest records it: the plan's read-back
 * checks. A decision built without them is checked for its own shape only; `run-platform-proposal.ts` always has them.
 */
export type DeploymentFacts = Readonly<{ potPoolFee?: number; unit?: Address; play?: Address }>;

export function deploymentFacts(plan: Readonly<{ checks?: readonly Readonly<{ key: string; functionName: string; expect: unknown }>[] }> | null | undefined): DeploymentFacts {
  const fact = (key: string, functionName: string) => plan?.checks?.find(check => check.key === key && check.functionName === functionName)?.expect;
  const fee = fact('potOracle', 'FEE');
  const unit = fact('playPriceAdapter', 'UNIT');
  const play = fact('playPriceAdapter', 'PLAY');
  return {
    ...(typeof fee === 'number' ? { potPoolFee: fee } : {}),
    ...(typeof unit === 'string' ? { unit: unit.toLowerCase() as Address } : {}),
    ...(typeof play === 'string' ? { play: play.toLowerCase() as Address } : {}),
  };
}

type Action = Readonly<{
  route: 'timelock' | 'safe';
  why: string;
  fields: readonly string[];
  build: (at: (key: string) => Address, input: Input, facts: DeploymentFacts) => readonly Omit<ProposalCall, 'to'>[];
}>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ATOMS = /^(0|[1-9][0-9]*)$/;

/** The venue's fee tiers and their tick spacing (Uniswap V3; the same on chain 4663, checked 2026-09-23). */
const TICK_SPACING: Readonly<Record<number, number>> = Object.freeze({ 100: 1, 500: 10, 3000: 60, 10000: 200 });

function fail(action: string, what: string): never {
  throw new ProposalError(`${action}: ${what}`);
}

const v = {
  address(action: string, input: Input, key: string): Address {
    const value = input[key];
    if (typeof value !== 'string' || !ADDRESS.test(value) || /^0x0{40}$/.test(value)) fail(action, `${key} must be a non-zero address`);
    return (value as string).toLowerCase() as Address;
  },
  bytes32(action: string, input: Input, key: string, allowZero = false): Hex {
    const value = input[key];
    if (typeof value !== 'string' || !BYTES32.test(value) || (!allowZero && /^0x0{64}$/.test(value))) fail(action, `${key} must be a ${allowZero ? '' : 'non-zero '}32-byte hex value`);
    return (value as string).toLowerCase() as Hex;
  },
  atoms(action: string, input: Input, key: string, positive = true): bigint {
    const value = input[key];
    if (typeof value !== 'string' || !ATOMS.test(value) || (positive && value === '0')) fail(action, `${key} must be ${positive ? 'a positive' : 'a'} whole number written as a string`);
    return BigInt(value as string);
  },
  int(action: string, input: Input, key: string, min: number, max: number): number {
    const value = input[key];
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(action, `${key} must be an integer from ${min} to ${max}`);
    return value as number;
  },
  bps(action: string, input: Input, key: string): number {
    return v.int(action, input, key, 0, 10_000);
  },
};

const ACTIONS: Readonly<Record<string, Action>> = Object.freeze({
  'forward-genesis-lines': {
    route: 'timelock', fields: [],
    why: 'moves the sale principal line to the sale reserve and the liquidity line to the liquidity vault, once each (stage 2 opening)',
    build: at => [
      { target: 'saleLineEscrow', artifact: 'GenesisLineEscrow', functionName: 'forward', args: [at('pot'), at('saleReserve')] },
      { target: 'polLineEscrow', artifact: 'GenesisLineEscrow', functionName: 'forward', args: [at('pot'), at('marketVault')] },
    ],
  },
  'set-seat-eligibility': {
    route: 'timelock', fields: ['attestationRoot', 'rulesHash'],
    why: 'names the eligibility attestation set seat power is conditioned on',
    build: (_at, input) => [{ target: 'seatPower', artifact: 'SeatPowerController', functionName: 'setEligibility', args: [v.bytes32('set-seat-eligibility', input, 'attestationRoot'), v.bytes32('set-seat-eligibility', input, 'rulesHash')] }],
  },
  'freeze-sale-terms': {
    route: 'timelock', fields: ['priceWeiPerSeat', 'seatsForSale', 'softCapSeats', 'saleStart', 'saleEnd', 'settleBy', 'activationTime', 'eligibilityRoot', 'termsHash', 'uses'],
    why: 'freezes the founding sale terms (D-K4, D-K5, D-K7): price, seats, window, settlement deadline, activation, eligibility root and the four uses of funds',
    build: (_at, input) => {
      const a = 'freeze-sale-terms';
      const seatsForSale = v.atoms(a, input, 'seatsForSale');
      const softCapSeats = v.atoms(a, input, 'softCapSeats');
      if (softCapSeats > seatsForSale) fail(a, 'the soft cap cannot exceed the seats for sale');
      const saleStart = v.int(a, input, 'saleStart', 1, 2 ** 48);
      const saleEnd = v.int(a, input, 'saleEnd', 1, 2 ** 48);
      const settleBy = v.int(a, input, 'settleBy', 1, 2 ** 48);
      const activationTime = v.int(a, input, 'activationTime', 1, 2 ** 48);
      if (saleEnd <= saleStart) fail(a, 'the sale must end after it starts');
      if (settleBy <= saleEnd) fail(a, 'the settlement deadline must come after the sale ends');
      if (activationTime < saleEnd) fail(a, 'activation cannot come before the sale ends');
      const uses = input.uses;
      if (!Array.isArray(uses) || uses.length !== 4) fail(a, 'uses must be exactly four { to, bps } lines');
      const lines = (uses as Input[]).map(use => ({ to: v.address(a, use, 'to'), bps: v.bps(a, use, 'bps') }));
      if (lines.reduce((sum, line) => sum + line.bps, 0) !== 10_000) fail(a, 'the four uses must add up to 10000 basis points');
      return [{
        target: 'sale', artifact: 'GenesisSale', functionName: 'freezeTerms',
        args: [{ priceWeiPerSeat: v.atoms(a, input, 'priceWeiPerSeat'), seatsForSale, softCapSeats, saleStart: BigInt(saleStart), saleEnd: BigInt(saleEnd), settleBy: BigInt(settleBy), activationTime: BigInt(activationTime), eligibilityRoot: v.bytes32(a, input, 'eligibilityRoot'), termsHash: v.bytes32(a, input, 'termsHash'), uses: lines }],
      }];
    },
  },
  'freeze-pool-terms': {
    route: 'timelock',
    fields: ['token0', 'token1', 'fee', 'tickLower', 'tickUpper', 'amount0', 'amount1', 'amount0Min', 'amount1Min', 'sqrtPriceX96', 'sqrtPriceMinX96', 'sqrtPriceMaxX96', 'observationCardinalityNext', 'termsHash'],
    why: 'freezes the protocol-owned pool: pair, fee tier, range, amounts, the initial price and the band the pool must be in when the position opens',
    build: (at, input, facts) => {
      const a = 'freeze-pool-terms';
      const token0 = v.address(a, input, 'token0');
      const token1 = v.address(a, input, 'token1');
      if (token0 >= token1) fail(a, 'token0 must be the lower address');
      // The protocol's position has to sit in the pool every price is read from: the platform's POT against WETH, at
      // the tier the deployed oracle reads. Any other pool would hold the liquidity where nothing prices it.
      const [low, high] = [at('pot'), at('weth')].sort();
      if (token0 !== low || token1 !== high) fail(a, `the pool must pair the platform's POT with WETH (${low}, ${high})`);
      const fee = v.int(a, input, 'fee', 1, 1_000_000);
      const spacing = TICK_SPACING[fee];
      if (!spacing) fail(a, `fee ${fee} is not one of the venue's tiers (${Object.keys(TICK_SPACING).join(', ')})`);
      if (facts.potPoolFee !== undefined && fee !== facts.potPoolFee) fail(a, `fee ${fee} is not the tier the oracle reads (${facts.potPoolFee})`);
      const tickLower = v.int(a, input, 'tickLower', -887272, 887272);
      const tickUpper = v.int(a, input, 'tickUpper', -887272, 887272);
      if (tickLower >= tickUpper) fail(a, 'tickLower must be below tickUpper');
      if (tickLower % spacing !== 0 || tickUpper % spacing !== 0) fail(a, `both ticks must be multiples of the ${fee} tier's spacing of ${spacing}`);
      const amount0 = v.atoms(a, input, 'amount0', false);
      const amount1 = v.atoms(a, input, 'amount1', false);
      const amount0Min = v.atoms(a, input, 'amount0Min', false);
      const amount1Min = v.atoms(a, input, 'amount1Min', false);
      if (amount0Min > amount0 || amount1Min > amount1) fail(a, 'a minimum cannot exceed its amount');
      const sqrtPriceX96 = v.atoms(a, input, 'sqrtPriceX96');
      const sqrtPriceMinX96 = v.atoms(a, input, 'sqrtPriceMinX96');
      const sqrtPriceMaxX96 = v.atoms(a, input, 'sqrtPriceMaxX96');
      if (sqrtPriceMaxX96 >= BigInt(2) ** BigInt(160)) fail(a, 'a Q64.96 square-root price fits in 160 bits');
      if (sqrtPriceMinX96 > sqrtPriceX96 || sqrtPriceX96 > sqrtPriceMaxX96) fail(a, 'the band must contain the initial price');
      const observationCardinalityNext = v.int(a, input, 'observationCardinalityNext', 0, 65535);
      return [{
        target: 'polManager', artifact: 'POLManager', functionName: 'freezePoolTerms',
        args: [{ token0, token1, fee, tickLower, tickUpper, amount0, amount1, amount0Min, amount1Min, sqrtPriceX96, sqrtPriceMinX96, sqrtPriceMaxX96, observationCardinalityNext, termsHash: v.bytes32(a, input, 'termsHash') }],
      }];
    },
  },
  'open-initial-position': {
    route: 'timelock', fields: ['deadline'],
    why: 'opens the protocol-owned position on the frozen terms',
    build: (_at, input) => [{ target: 'polManager', artifact: 'POLManager', functionName: 'openInitialPosition', args: [BigInt(v.int('open-initial-position', input, 'deadline', 1, 2 ** 48))] }],
  },
  'set-cash-budget': {
    route: 'timelock', fields: ['asset', 'amount'],
    why: 'sets how much cash of one asset the allocator may commit out of the treasury (D-K6)',
    build: (_at, input) => [{ target: 'controller', artifact: 'CapitalAllocationController', functionName: 'setBackedAvailableBudget', args: [v.address('set-cash-budget', input, 'asset'), v.atoms('set-cash-budget', input, 'amount', false)] }],
  },
  'set-period-policy': {
    route: 'timelock', fields: ['periodId', 'buybackBudget', 'partnerBudget', 'carryOverBps'],
    why: 'fixes a period’s buyback and partner budgets and its carry-over before the period starts (D-K6)',
    build: (_at, input) => {
      const a = 'set-period-policy';
      return [{ target: 'capitalPolicy', artifact: 'CapitalAllocationPolicy', functionName: 'setPolicy', args: [BigInt(v.int(a, input, 'periodId', 1, 2 ** 48)), v.atoms(a, input, 'buybackBudget', false), v.atoms(a, input, 'partnerBudget', false), v.bps(a, input, 'carryOverBps')] }];
    },
  },
  'open-period': {
    route: 'timelock', fields: ['periodId', 'surplus', 'approvedCosts', 'lossToRecover', 'cashFloor', 'evidenceHash'],
    why: 'opens a period with its evidenced surplus; the contract computes the budgets',
    build: (_at, input) => {
      const a = 'open-period';
      return [{ target: 'capitalPolicy', artifact: 'CapitalAllocationPolicy', functionName: 'openPeriod', args: [BigInt(v.int(a, input, 'periodId', 1, 2 ** 48)), { surplus: v.atoms(a, input, 'surplus', false), approvedCosts: v.atoms(a, input, 'approvedCosts', false), lossToRecover: v.atoms(a, input, 'lossToRecover', false), cashFloor: v.atoms(a, input, 'cashFloor', false), evidenceHash: v.bytes32(a, input, 'evidenceHash') }] }];
    },
  },
  'close-period': {
    route: 'timelock', fields: ['periodId'],
    why: 'closes a period; what it did not spend carries over at the rate fixed before it began',
    build: (_at, input) => [{ target: 'capitalPolicy', artifact: 'CapitalAllocationPolicy', functionName: 'closePeriod', args: [BigInt(v.int('close-period', input, 'periodId', 1, 2 ** 48))] }],
  },
  'set-buyback-limits': {
    route: 'timelock', fields: ['maxBatch', 'minDepth', 'maxSlippageBps', 'maxParticipationBps', 'maxPriceAge'],
    why: 'sets the buyback executor’s batch, depth, slippage, participation and price-age limits (D-K6)',
    build: (_at, input) => {
      const a = 'set-buyback-limits';
      const maxParticipationBps = v.bps(a, input, 'maxParticipationBps');
      if (maxParticipationBps === 0) fail(a, 'a participation limit of zero would stop every buyback; pause the executor instead');
      return [{ target: 'buyback', artifact: 'BuybackExecutor', functionName: 'setLimits', args: [{ maxBatch: v.atoms(a, input, 'maxBatch'), minDepth: v.atoms(a, input, 'minDepth', false), maxSlippageBps: v.bps(a, input, 'maxSlippageBps'), maxParticipationBps, maxPriceAge: BigInt(v.int(a, input, 'maxPriceAge', 1, 2 ** 48)) }] }];
    },
  },
  'set-strategy-limits': {
    route: 'timelock', fields: ['totalBps', 'perUnderlyingBps', 'cashFloorBps', 'maxPriceDeviationBps', 'maxExitSlippageBps', 'minRebalanceInterval', 'cashFloorAbsolute', 'maxTicket', 'navMaxAge'],
    why: 'sets the strategy quota, concentration, cash floor and routing limits (V0.4 page 23)',
    build: (_at, input) => {
      const a = 'set-strategy-limits';
      return [{ target: 'strategy', artifact: 'StrategyManager', functionName: 'setLimits', args: [{ totalBps: v.bps(a, input, 'totalBps'), perUnderlyingBps: v.bps(a, input, 'perUnderlyingBps'), cashFloorBps: v.bps(a, input, 'cashFloorBps'), maxPriceDeviationBps: v.bps(a, input, 'maxPriceDeviationBps'), maxExitSlippageBps: v.bps(a, input, 'maxExitSlippageBps'), minRebalanceInterval: BigInt(v.int(a, input, 'minRebalanceInterval', 0, 2 ** 48)), cashFloorAbsolute: v.atoms(a, input, 'cashFloorAbsolute', false), maxTicket: v.atoms(a, input, 'maxTicket'), navMaxAge: v.atoms(a, input, 'navMaxAge') }] }];
    },
  },
  'approve-strategy-adapter': {
    route: 'timelock', fields: ['adapter', 'underlying'],
    why: 'approves one adapter for one underlying, after its asset, venue and oracle were verified item by item',
    build: (_at, input) => [{ target: 'strategy', artifact: 'StrategyManager', functionName: 'approveAdapter', args: [v.address('approve-strategy-adapter', input, 'adapter'), v.bytes32('approve-strategy-adapter', input, 'underlying')] }],
  },
  'set-issuance-limits': {
    route: 'timelock', fields: ['monthlyCapBps', 'referenceMultipleBps', 'floorMultipleBps', 'maxDiscountBps', 'minObservationWindow', 'navMaxAge'],
    why: 'sets the issuance caps and the quote baseline (D-K11, V0.4 page 29)',
    build: (_at, input) => {
      const a = 'set-issuance-limits';
      // The contract's own refusals, said earlier and in words (IssuanceController.setLimits).
      const monthlyCapBps = v.int(a, input, 'monthlyCapBps', 1, 10_000);
      const referenceMultipleBps = v.int(a, input, 'referenceMultipleBps', 10_001, 65_535);
      const floorMultipleBps = v.int(a, input, 'floorMultipleBps', 10_001, 65_535);
      const maxDiscountBps = v.int(a, input, 'maxDiscountBps', 0, 9_999);
      const minObservationWindow = v.int(a, input, 'minObservationWindow', 30 * 86_400, 2 ** 48);
      return [{ target: 'issuance', artifact: 'IssuanceController', functionName: 'setLimits', args: [{ monthlyCapBps, referenceMultipleBps, floorMultipleBps, maxDiscountBps, minObservationWindow: BigInt(minObservationWindow), navMaxAge: v.atoms(a, input, 'navMaxAge') }] }];
    },
  },
  'initialise-guard': {
    route: 'timelock', fields: ['guard'],
    why: 'sets b_guard once, after genesis assets, refund liabilities and locked uses are settled; it can only be raised afterwards',
    build: (_at, input) => [{ target: 'issuance', artifact: 'IssuanceController', functionName: 'initialiseGuard', args: [v.atoms('initialise-guard', input, 'guard')] }],
  },
  'open-play-season': {
    route: 'timelock', fields: ['id', 'budgetAtoms', 'reservedAtoms', 'rewardBasisPoints'],
    why: 'opens a $PLAY season with its budget and the reward rate r (card 16)',
    build: (_at, input) => {
      const a = 'open-play-season';
      const budget = v.atoms(a, input, 'budgetAtoms');
      const reserved = v.atoms(a, input, 'reservedAtoms', false);
      if (reserved > budget) fail(a, 'the reserved part cannot exceed the budget');
      return [{ target: 'playSeason', artifact: 'PlaySeason', functionName: 'openSeason', args: [BigInt(v.int(a, input, 'id', 1, 2 ** 48)), budget, reserved, BigInt(v.int(a, input, 'rewardBasisPoints', 1, 10_000))] }];
    },
  },
  'set-play-price-source': {
    route: 'timelock',
    fields: ['factory', 'quote', 'fee', 'windowSeconds', 'referenceWindowSeconds', 'maxDeviationBps', 'minDepth', 'depthBandBps', 'maxQuietSeconds', 'quoteUsdFeed', 'unitUsdFeed', 'maxFeedAgeSeconds', 'sequencerFeed', 'sequencerGraceSeconds'],
    why: 'names the PLAY market each round is priced from and every check the price passes (v1.3 page 8); every value is the project’s decision, and a new source is a new configuration version',
    build: (_at, input, facts) => {
      const a = 'set-play-price-source';
      const quote = v.address(a, input, 'quote');
      if (facts.play && quote === facts.play) fail(a, 'the quote cannot be $PLAY itself');
      const fee = v.int(a, input, 'fee', 1, 1_000_000);
      if (!TICK_SPACING[fee]) fail(a, `fee ${fee} is not one of the venue’s tiers (${Object.keys(TICK_SPACING).join(', ')})`);
      const window = v.int(a, input, 'windowSeconds', 1, 2 ** 32 - 1);
      const referenceWindow = v.int(a, input, 'referenceWindowSeconds', 1, 2 ** 32 - 1);
      if (referenceWindow <= window) fail(a, 'the reference window must be longer than W, or the deviation check compares the window with itself');
      const maxDeviationBps = v.int(a, input, 'maxDeviationBps', 1, 10_000);
      const depthBandBps = v.int(a, input, 'depthBandBps', 1, 10_000);
      const maxQuiet = v.int(a, input, 'maxQuietSeconds', 1, 2 ** 32 - 1);
      const quoteUsd = feed(a, input, 'quoteUsdFeed');
      const unitUsd = feed(a, input, 'unitUsdFeed');
      const maxFeedAge = v.int(a, input, 'maxFeedAgeSeconds', 0, 2 ** 32 - 1);
      const direct = quoteUsd === ZERO_ADDRESS;
      if (facts.unit && direct !== (quote === facts.unit)) fail(a, direct ? 'a quote other than the settlement asset needs its dollar feed' : 'priced in the settlement asset itself, there is nothing for a feed to convert');
      if (direct && (unitUsd !== ZERO_ADDRESS || maxFeedAge !== 0)) fail(a, 'without a quote feed there is no conversion: unitUsdFeed must be none and maxFeedAgeSeconds 0');
      if (!direct && maxFeedAge === 0) fail(a, 'maxFeedAgeSeconds must be positive when a feed converts the price');
      const sequencer = feed(a, input, 'sequencerFeed');
      const sequencerGrace = v.int(a, input, 'sequencerGraceSeconds', 0, 2 ** 32 - 1);
      if ((sequencer === ZERO_ADDRESS) !== (sequencerGrace === 0)) fail(a, 'a sequencer feed and its grace come together, or neither');
      return [{
        target: 'playPriceAdapter', artifact: 'PlayPriceAdapter', functionName: 'setSource',
        args: [{
          factory: v.address(a, input, 'factory'), quote, fee, window, referenceWindow, maxDeviationBps, minDepth: v.atoms(a, input, 'minDepth'),
          depthBandBps, maxQuiet, quoteUsd, unitUsd, maxFeedAge, sequencer, sequencerGrace,
        }],
      }];
    },
  },
  'transfer-play-fdn': {
    route: 'timelock', fields: ['to', 'amountAtoms'],
    why: 'moves part of what the $PLAY season did not spend to the FDN, only once the season has ended and within F_available = B − C − P − F (v1.3 page 16); every round still waiting keeps its cap',
    build: (_at, input) => [{ target: 'playSeason', artifact: 'PlaySeason', functionName: 'transferToFdn', args: [v.address('transfer-play-fdn', input, 'to'), v.atoms('transfer-play-fdn', input, 'amountAtoms')] }],
  },
  'register-reward-schedule': {
    route: 'timelock', fields: ['delays'],
    why: 'registers a delivery schedule for reward roots, for example V0.4 page 21’s 50/25/25 tranches',
    build: (_at, input) => [{ target: 'rootManager', artifact: 'RewardRootManager', functionName: 'registerSchedule', args: [delays('register-reward-schedule', input)] }],
  },
  'register-partner-schedule': {
    route: 'timelock', fields: ['delays'],
    why: 'registers a delivery schedule for partner distributions',
    build: (_at, input) => [{ target: 'partnerManager', artifact: 'PartnerDistributionManager', functionName: 'registerSchedule', args: [delays('register-partner-schedule', input, true)] }],
  },
  'register-protocol': {
    route: 'timelock', fields: ['agreementHash', 'revenueScopeHash', 'contributionRateBps', 'termEnd', 'settlementPolicy'],
    why: 'registers a partner dApp and creates its receiver',
    build: (_at, input) => {
      const a = 'register-protocol';
      return [{ target: 'registry', artifact: 'ProtocolRegistry', functionName: 'register', args: [v.bytes32(a, input, 'agreementHash'), v.bytes32(a, input, 'revenueScopeHash'), v.bps(a, input, 'contributionRateBps'), BigInt(v.int(a, input, 'termEnd', 1, 2 ** 48)), v.int(a, input, 'settlementPolicy', 0, 255)] }];
    },
  },
  'release-unsold-sale-pot': {
    route: 'timelock', fields: ['to', 'amount'],
    why: 'takes back sale-reserve POT that no seat can ever claim; the open reservation is excluded by the contract',
    build: (_at, input) => [{ target: 'seats', artifact: 'SeatController', functionName: 'releaseUnsoldSalePOT', args: [v.address('release-unsold-sale-pot', input, 'to'), v.atoms('release-unsold-sale-pot', input, 'amount')] }],
  },
  'open-growth-round': {
    route: 'timelock', fields: ['expectedRoundId', 'asset', 'budget', 'weightEpochId', 'votingStart', 'votingEnd', 'quorumBps', 'projectCapBps', 'termsHash', 'projects'],
    why: 'opens a growth round (V0.4 p15, K3-3): its budget, the epoch whose seat power votes, the voting window, quorum, project cap and each project with its milestones',
    build: (_at, input) => {
      const a = 'open-growth-round';
      const votingStart = v.int(a, input, 'votingStart', 1, 2 ** 48);
      const votingEnd = v.int(a, input, 'votingEnd', 1, 2 ** 48);
      if (votingEnd <= votingStart) fail(a, 'voting must end after it starts');
      const projects = input.projects;
      if (!Array.isArray(projects) || projects.length === 0) fail(a, 'projects must list at least one project');
      const built = (projects as Input[]).map((project, i) => {
        const shares = project.milestoneBps;
        if (!Array.isArray(shares) || shares.length === 0 || shares.some(bps => !Number.isSafeInteger(bps) || (bps as number) <= 0 || (bps as number) > 10_000)
          || (shares as number[]).reduce((sum, bps) => sum + bps, 0) !== 10_000) {
          fail(a, `project ${i}: milestoneBps must be positive shares adding up to 10000`);
        }
        const related = project.relatedHouses;
        if (!Array.isArray(related) || related.some(id => !Number.isSafeInteger(id) || (id as number) < 1)) fail(a, `project ${i}: relatedHouses must list House ids`);
        return { recipient: v.address(a, project, 'recipient'), milestoneBps: shares as number[], relatedHouses: (related as number[]).map(id => BigInt(id)) };
      });
      return [{
        target: 'growth', artifact: 'GrowthBudgetGovernor', functionName: 'openRound',
        args: [{
          expectedRoundId: BigInt(v.int(a, input, 'expectedRoundId', 1, 2 ** 48)), asset: v.address(a, input, 'asset'), budget: v.atoms(a, input, 'budget'),
          weightEpochId: BigInt(v.int(a, input, 'weightEpochId', 1, 2 ** 48)), votingStart: BigInt(votingStart), votingEnd: BigInt(votingEnd),
          quorumBps: v.int(a, input, 'quorumBps', 1, 10_000), projectCapBps: v.int(a, input, 'projectCapBps', 1, 10_000),
          termsHash: v.bytes32(a, input, 'termsHash'), projects: built,
        }],
      }];
    },
  },
  'confirm-milestone': {
    route: 'timelock', fields: ['roundId', 'projectId', 'milestoneIndex'],
    why: 'confirms a growth grant milestone after review; the escrow releases that share',
    build: (_at, input) => {
      const a = 'confirm-milestone';
      return [{ target: 'growth', artifact: 'GrowthBudgetGovernor', functionName: 'confirmMilestone', args: [BigInt(v.int(a, input, 'roundId', 1, 2 ** 48)), BigInt(v.int(a, input, 'projectId', 1, 2 ** 48)), BigInt(v.int(a, input, 'milestoneIndex', 0, 255))] }];
    },
  },
  'cancel-grant': {
    route: 'timelock', fields: ['roundId', 'projectId'],
    why: 'stops a growth grant; what it has not been paid returns to the unallocated budget',
    build: (_at, input) => {
      const a = 'cancel-grant';
      return [{ target: 'growth', artifact: 'GrowthBudgetGovernor', functionName: 'cancelGrant', args: [BigInt(v.int(a, input, 'roundId', 1, 2 ** 48)), BigInt(v.int(a, input, 'projectId', 1, 2 ** 48))] }];
    },
  },
  'return-unallocated': {
    route: 'timelock', fields: ['asset', 'to', 'amount'],
    why: 'sends growth budget no round has promised back where it came from',
    build: (_at, input) => {
      const a = 'return-unallocated';
      return [{ target: 'growth', artifact: 'GrowthBudgetGovernor', functionName: 'returnUnallocated', args: [v.address(a, input, 'asset'), v.address(a, input, 'to'), v.atoms(a, input, 'amount')] }];
    },
  },
  'open-bond-program': {
    route: 'safe', fields: ['asset', 'assetDecimals', 'discountBps', 'vestingSeconds', 'capacity', 'opensAt', 'closesAt'],
    why: 'opens a bond program (D-K11); the Safe holds PROGRAM_ROLE itself',
    build: (_at, input) => {
      const a = 'open-bond-program';
      const opensAt = v.int(a, input, 'opensAt', 1, 2 ** 48);
      const closesAt = v.int(a, input, 'closesAt', 1, 2 ** 48);
      if (closesAt <= opensAt) fail(a, 'a program must close after it opens');
      return [{ target: 'bonds', artifact: 'BondDepository', functionName: 'openProgram', args: [v.address(a, input, 'asset'), v.int(a, input, 'assetDecimals', 1, 36), v.bps(a, input, 'discountBps'), BigInt(v.int(a, input, 'vestingSeconds', 1, 2 ** 48)), v.atoms(a, input, 'capacity'), BigInt(opensAt), BigInt(closesAt)] }];
    },
  },
});

/** A partner schedule's delays must strictly increase; a reward schedule's may repeat (each contract's own rule). */
function delays(action: string, input: Input, strict = false): bigint[] {
  const list = input.delays;
  if (!Array.isArray(list) || list.length === 0 || list.length > 16) fail(action, 'delays must be 1 to 16 seconds values');
  const out = (list as unknown[]).map((value, i) => {
    if (!Number.isSafeInteger(value) || (value as number) < 0) fail(action, `delay ${i} must be a non-negative integer`);
    return BigInt(value as number);
  });
  for (let i = 1; i < out.length; i++) {
    if (out[i] < out[i - 1]) fail(action, 'delays must not decrease');
    if (strict && out[i] === out[i - 1]) fail(action, 'delays must strictly increase');
  }
  return out;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

/** A feed's address, or `none` for a feed that does not exist (the zero address the contract reads as absent). */
function feed(action: string, input: Input, key: string): Address {
  if (input[key] === 'none') return ZERO_ADDRESS;
  return v.address(action, input, key);
}

export const PROPOSAL_ACTIONS: readonly string[] = Object.freeze(Object.keys(ACTIONS));

/** Builds a proposal from a manifest's addresses. Unknown input keys are refused like missing ones. */
export function buildProposal(action: string, addresses: Readonly<Record<string, string>>, input: unknown, facts: DeploymentFacts = {}): Proposal {
  const spec = ACTIONS[action];
  if (!spec) throw new ProposalError(`unknown action "${action}"; known: ${PROPOSAL_ACTIONS.join(', ')}`);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new ProposalError(`${action}: the input must be a JSON object`);
  const keys = Object.keys(input);
  const extra = keys.filter(key => !spec.fields.includes(key));
  const missing = spec.fields.filter(key => !(key in input));
  if (extra.length) throw new ProposalError(`${action}: unknown input ${extra.join(', ')}`);
  if (missing.length) throw new ProposalError(`${action}: missing input ${missing.join(', ')}`);
  const at = (key: string): Address => {
    const found = addresses[key];
    if (!found || !ADDRESS.test(found)) throw new ProposalError(`${action}: the manifest has no "${key}" (is its stage deployed?)`);
    return found.toLowerCase() as Address;
  };
  const calls = spec.build(at, input as Input, facts).map(call => Object.freeze({ ...call, to: at(call.target) }));
  const salt = keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'bytes' }], [action, stringToHex(JSON.stringify(calls, (_k, value) => (typeof value === 'bigint' ? value.toString() : value)))]));
  return Object.freeze({ action, route: spec.route, why: spec.why, calls: Object.freeze(calls), salt });
}
