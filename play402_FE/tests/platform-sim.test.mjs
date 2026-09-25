import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { PlatformSimulatorError, DESIGN_VERSION, V13_RULES_VERSION } from './platform-sim/shared.ts';
import { genesisCoverage, genesisCoverageGrid } from './platform-sim/genesis-coverage.ts';
import { unlockPressureCurve } from './platform-sim/unlock-pressure.ts';
import { polEpochBudget, polSensitivityGrid, playEpochComparison, qualifiedContribution } from './platform-sim/pol-sensitivity.ts';
import { seatAllocation, seatShareGrid } from './platform-sim/seat-share.ts';
import { renderMarkdown, runSimulation } from './platform-sim/report.ts';
import { roundCap, allocateRoundRewards } from '../src/adapters/play-reward/index.ts';
import { splitRoundCash } from '../src/adapters/cash-split/index.ts';
import { captureJson } from '../src/adapters/mock/values.ts';

const T = 10n ** 18n;
const U = 10n ** 6n;
const EXAMPLE = new URL('../verification/platform-simulator.example.json', import.meta.url);

const genesisBase = () => ({
  designVersion: DESIGN_VERSION,
  genesisSupplyAtoms: (10_000_000n * T).toString(),
  maxSupplyEffectiveAtoms: (12_000_000n * T).toString(),
  seatPotAtoms: (1_000n * T).toString(),
  genesisSeats: 1000,
  initialLpPotAtoms: (500_000n * T).toString(),
  rewardReserve: { polAtoms: (1_300_000n * T).toString(), stakeAtoms: (500_000n * T).toString(), launchAtoms: (200_000n * T).toString() },
  teamAllocationAtoms: (2_000_000n * T).toString(),
  protocolInventoryAtoms: (1_000_000n * T).toString(),
  monthlyCapBps: 200,
});
const committedBase = 1_000_000n * T + 500_000n * T + 2_000_000n * T + 2_000_000n * T + 1_000_000n * T; // 6.5M POT

const polBase = () => ({
  designVersion: DESIGN_VERSION,
  contributionAtoms: (100n * U).toString(),
  stablecoinUnit: U.toString(),
  potUnit: T.toString(),
  priceScale: T.toString(),
  marketReferencePriceScaled: (T / 20n).toString(), // 0.05 U per POT
  navScaled: (T / 20n).toString(),
  appBudgetAtoms: (10_000n * T).toString(),
  marketCapBps: 5000,
  navCapBps: 2500,
  singleDappCapBps: 2500,
  affiliatedCapBps: 2000,
  dailypotAffiliated: true,
  launchBudgetAtoms: (20n * T).toString(),
  userShareBps: 7000,
});

const unlockBase = () => ({
  designVersion: DESIGN_VERSION,
  epochDays: 30,
  minLockDays: 180,
  exitCooldownDays: 30,
  seatPotAtoms: (1_000n * T).toString(),
  horizonEpochs: 12,
  cohorts: [
    { label: 'genesis', activationEpoch: 1, seats: 1000, exitRatioBps: 5000 },
    { label: 'later', activationEpoch: 3, seats: 500, exitRatioBps: 3000 },
  ],
  teamVesting: { totalAtoms: (10n * T).toString(), cliffEpochs: 2, vestingEpochs: 3 },
  otherUnlocks: [{ label: 'bond', epoch: 12, atoms: (100_000n * T).toString() }],
  lpPotAtoms: (500_000n * T).toString(),
  lpEthWei: (100n * T).toString(),
  ethUnit: T.toString(),
  ethUsdScaledList: [(3000n * T).toString(), (1500n * T).toString()],
  priceScale: T.toString(),
});

function rejects(fn, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof PlatformSimulatorError, 'simulator error class');
    assert.equal(error.code, code);
    assert.deepEqual(Reflect.ownKeys(error).sort(), ['code', 'message', 'name', 'stack'].sort());
    assert.match(error.message, /^[\x20-\x7e]+$/, 'ASCII message, no input echoed');
    return true;
  });
}

function deepFrozen(value) {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(deepFrozen);
}

// ============ genesis coverage ============

test('ES01 genesis coverage is the V0.4 page-19 inequality with exact slack and shortfall', () => {
  const covered = genesisCoverage(genesisBase());
  assert.equal(covered.committedAtoms, committedBase.toString());
  assert.equal(covered.covered, true);
  assert.equal(covered.slackAtoms, (10_000_000n * T - committedBase).toString());
  assert.equal(covered.shortfallAtoms, '0');
  assert.equal(covered.salePrincipalAtoms, (1_000_000n * T).toString());
  assert.equal(covered.rewardReserveAtoms, (2_000_000n * T).toString());
  const exact = genesisCoverage({ ...genesisBase(), genesisSupplyAtoms: committedBase.toString() });
  assert.equal(exact.covered, true);
  assert.equal(exact.slackAtoms, '0');
  const short = genesisCoverage({ ...genesisBase(), genesisSupplyAtoms: (committedBase - 1n).toString() });
  assert.equal(short.covered, false);
  assert.equal(short.shortfallAtoms, '1');
  assert.equal(short.slackAtoms, '0');
});

test('ES02 the coverage grid keeps K outer and N inner, slack falls along each axis, and every row balances', () => {
  const { seatPotAtoms, genesisSeats, ...rest } = genesisBase();
  assert.ok(seatPotAtoms && genesisSeats);
  const grid = genesisCoverageGrid({
    ...rest,
    seatPotAtomsList: [(1_000n * T).toString(), (2_000n * T).toString()],
    genesisSeatsList: [1000, 2000],
  });
  assert.equal(grid.rows.length, 4);
  assert.deepEqual(grid.rows.map(r => [r.seatPotAtoms, r.genesisSeats]), [
    [(1_000n * T).toString(), 1000], [(1_000n * T).toString(), 2000], [(2_000n * T).toString(), 1000], [(2_000n * T).toString(), 2000],
  ]);
  assert.ok(BigInt(grid.rows[0].slackAtoms) > BigInt(grid.rows[1].slackAtoms), 'more seats, less slack');
  assert.ok(BigInt(grid.rows[0].slackAtoms) > BigInt(grid.rows[2].slackAtoms), 'bigger K, less slack');
  for (const row of grid.rows) {
    const sum = BigInt(row.salePrincipalAtoms) + BigInt(row.initialLpPotAtoms) + BigInt(row.rewardReserveAtoms)
      + BigInt(row.teamAllocationAtoms) + BigInt(row.protocolInventoryAtoms);
    assert.equal(row.committedAtoms, sum.toString());
    assert.equal(BigInt(row.slackAtoms) - BigInt(row.shortfallAtoms), BigInt(row.genesisSupplyAtoms) - sum);
  }
});

test('ES03 monthly cap, bond room and PoL runway derive from the genesis numbers', () => {
  const c = genesisCoverage(genesisBase());
  assert.equal(c.monthlyRewardCapAtoms, ((10_000_000n * T * 200n) / 10000n).toString());
  assert.equal(c.bondRoomAtoms, (2_000_000n * T).toString());
  assert.equal(c.polBudgetEpochsAtCap, ((1_300_000n * T) / ((10_000_000n * T * 200n) / 10000n)).toString());
  rejects(() => genesisCoverage({ ...genesisBase(), maxSupplyEffectiveAtoms: (9_999_999n * T).toString() }), 'INVALID_SIMULATOR_INPUT');
  const zeroCap = genesisCoverage({ ...genesisBase(), monthlyCapBps: 0 });
  assert.equal(zeroCap.monthlyRewardCapAtoms, '0');
  assert.equal(zeroCap.polBudgetEpochsAtCap, null);
});

// ============ unlock pressure ============

test('ES04 the withdrawable epoch is activation plus L plus T_exit, floored to epochs; cohorts past the horizon are reported', () => {
  const curve = unlockPressureCurve(unlockBase());
  const byEpoch = Object.fromEntries(curve.rows.map(r => [r.epoch, r]));
  assert.equal(byEpoch[8].seatsWithdrawable, 1000, 'genesis: (30 + 180 + 30) / 30 = 8');
  assert.equal(byEpoch[10].seatsWithdrawable, 500, 'later: (90 + 210) / 30 = 10');
  assert.equal(byEpoch[7].seatsWithdrawable, 0);
  assert.equal(byEpoch[8].seatPrincipalAtoms, (1000n * 1_000n * T).toString());
  assert.equal(byEpoch[8].seatSellableAtoms, (1000n * 1_000n * T / 2n).toString(), 'half of the cohort exits');
  const boundary = unlockPressureCurve({ ...unlockBase(), minLockDays: 200, exitCooldownDays: 10 });
  assert.equal(Object.fromEntries(boundary.rows.map(r => [r.epoch, r]))[8].seatsWithdrawable, 1000, 'exact multiple lands on the epoch itself');
  const short = unlockPressureCurve({ ...unlockBase(), horizonEpochs: 5 });
  assert.equal(short.beyondHorizonAtoms, (1000n * 1_000n * T / 2n + 500n * 1_000n * T * 3n / 10n + 100_000n * T).toString());
});

test('ES05 cumulative supply never falls and the horizon total is the sum of seats, team vesting and other unlocks', () => {
  const curve = unlockPressureCurve(unlockBase());
  let previous = 0n;
  let teamTotal = 0n;
  for (const row of curve.rows) {
    assert.ok(BigInt(row.cumulativeSellableAtoms) >= previous, 'cumulative is non-decreasing');
    previous = BigInt(row.cumulativeSellableAtoms);
    teamTotal += BigInt(row.teamVestedAtoms);
    if (row.epoch <= 2) assert.equal(row.teamVestedAtoms, '0', 'nothing vests before the cliff');
  }
  assert.equal(teamTotal, 10n * T, 'the whole team allocation vests inside the horizon');
  const byEpoch = Object.fromEntries(curve.rows.map(r => [r.epoch, r]));
  assert.equal(byEpoch[3].teamVestedAtoms, (3n * T + 333333333333333333n).toString().slice(0, 0) + ((10n * T) / 3n).toString(), 'floor per epoch');
  assert.equal(byEpoch[5].teamVestedAtoms, (10n * T - 2n * ((10n * T) / 3n)).toString(), 'the remainder lands in the last vesting epoch');
  const expectedTotal = 1000n * 1_000n * T / 2n + 500n * 1_000n * T * 3n / 10n + 10n * T + 100_000n * T;
  assert.equal(curve.totalSellableAtoms, expectedTotal.toString());
  assert.equal(curve.rows.at(-1).cumulativeSellableAtoms, expectedTotal.toString());
});

test('ES06 LP ratios and the one-shot dump follow the constant product, and an empty pool yields nulls', () => {
  const curve = unlockPressureCurve({ ...unlockBase(), cohorts: [{ label: 'g', activationEpoch: 1, seats: 500, exitRatioBps: 10000 }], teamVesting: { totalAtoms: '0', cliffEpochs: 0, vestingEpochs: 1 }, otherUnlocks: [] });
  const row = curve.rows.find(r => r.epoch === 8);
  assert.equal(row.newSellableAtoms, (500_000n * T).toString(), 'exactly the pool size');
  assert.equal(row.newVsLpPotBps, '10000');
  assert.equal(row.dumpEthOutWei, (50n * T).toString(), 'x = lpPot drains half the ETH side');
  assert.equal(row.dumpPriceAfterBps, '2500', 'price falls to a quarter');
  assert.deepEqual(row.dumpUsdScaledList, [(50n * 3000n * T).toString(), (50n * 1500n * T).toString()]);
  const empty = unlockPressureCurve({ ...unlockBase(), lpPotAtoms: '0', lpEthWei: '0' });
  const any = empty.rows.find(r => r.epoch === 8);
  assert.equal(any.newVsLpPotBps, null);
  assert.equal(any.dumpEthOutWei, null);
  assert.equal(any.dumpPriceAfterBps, null);
});

// ============ PoL sensitivity ============

test('ES07 qualified contribution is the protocol bucket and never includes sponsorship', () => {
  const c = qualifiedContribution({ grossTicketSalesAtoms: (100n * U).toString(), sponsorshipAtoms: (10n * U).toString(), contributionRateBps: 1500, rulesVersion: V13_RULES_VERSION });
  const v13 = splitRoundCash({ participationAtoms: (100n * U).toString(), sponsorshipAtoms: (10n * U).toString(), rulesVersion: V13_RULES_VERSION });
  assert.equal(c.qualifiedContributionAtoms, (15n * U).toString());
  assert.equal(c.v13ProtocolShareAtoms, v13.protocolAtoms);
  assert.ok(BigInt(c.differenceAtoms) <= 2n, 'matches the v1.3 split within rounding');
  assert.equal(c.jackpotTotalAtoms, v13.jackpotTotalAtoms, 'sponsorship only moves the jackpot');
  assert.equal(c.sponsorshipCounted, false);
  const zero = qualifiedContribution({ grossTicketSalesAtoms: (100n * U).toString(), sponsorshipAtoms: '0', contributionRateBps: 0, rulesVersion: V13_RULES_VERSION });
  assert.equal(zero.qualifiedContributionAtoms, '0');
  rejects(() => qualifiedContribution({ grossTicketSalesAtoms: '1', sponsorshipAtoms: '0', contributionRateBps: 1500, rulesVersion: 'other' }), 'UNSUPPORTED_RULES_VERSION');
});

test('ES08 the binding term is identified with the budget > nav > market tie-break', () => {
  const nav = polEpochBudget(polBase());
  assert.equal(nav.marketTermAtoms, (1000n * T).toString(), '50 U at 0.05 U per POT');
  assert.equal(nav.navTermAtoms, (500n * T).toString(), '25 U at b = 0.05');
  assert.equal(nav.eAppAtoms, (500n * T).toString());
  assert.equal(nav.bindingTerm, 'nav');
  const market = polEpochBudget({ ...polBase(), marketReferencePriceScaled: (T / 5n).toString() });
  assert.equal(market.eAppAtoms, (250n * T).toString());
  assert.equal(market.bindingTerm, 'market');
  const budget = polEpochBudget({ ...polBase(), appBudgetAtoms: (100n * T).toString() });
  assert.equal(budget.eAppAtoms, (100n * T).toString());
  assert.equal(budget.bindingTerm, 'budget');
  const tie = polEpochBudget({ ...polBase(), marketReferencePriceScaled: (T / 10n).toString() });
  assert.equal(tie.marketTermAtoms, tie.navTermAtoms, 'p = 2b makes both terms equal');
  assert.equal(tie.bindingTerm, 'nav', 'ties resolve to nav before market');
});

test('ES09 missing or zero prices pause new confirmations and the effective price is max(market, b)', () => {
  const noMarket = polEpochBudget({ ...polBase(), marketReferencePriceScaled: null });
  assert.equal(noMarket.status, 'paused');
  assert.equal(noMarket.pauseReason, 'market-price-unavailable');
  assert.equal(noMarket.eAppAtoms, '0');
  assert.equal(noMarket.bindingTerm, 'paused');
  const zeroNav = polEpochBudget({ ...polBase(), navScaled: '0' });
  assert.equal(zeroNav.status, 'paused');
  assert.equal(zeroNav.pauseReason, 'nav-unavailable');
  const lowMarket = polEpochBudget({ ...polBase(), marketReferencePriceScaled: (T / 50n).toString() });
  assert.equal(lowMarket.effectivePriceScaled, (T / 20n).toString(), 'b floors the reference price');
  assert.equal(lowMarket.status, 'computed');
});

test('ES10 caps, launch fill and the user split are exact identities', () => {
  const r = polEpochBudget(polBase());
  assert.equal(r.effectiveCapBps, 2000, 'affiliated cap binds for a self-operated dApp');
  assert.equal(r.dappRewardAtoms, (100n * T).toString());
  assert.equal(BigInt(r.dappRewardAtoms) + BigInt(r.capRetainedAtoms), BigInt(r.eAppAtoms));
  assert.equal(r.launchFillAtoms, (20n * T).toString());
  assert.equal(r.launchUnusedAtoms, '0');
  assert.equal(r.totalToDailypotAtoms, (120n * T).toString());
  assert.equal(r.userAllocationAtoms, (84n * T).toString());
  assert.equal(r.operatorAllocationAtoms, (36n * T).toString());
  const unaffiliated = polEpochBudget({ ...polBase(), dailypotAffiliated: false });
  assert.equal(unaffiliated.effectiveCapBps, 2500);
  assert.equal(unaffiliated.dappRewardAtoms, (125n * T).toString());
  const bigLaunch = polEpochBudget({ ...polBase(), launchBudgetAtoms: (1_000n * T).toString() });
  assert.equal(bigLaunch.launchFillAtoms, (400n * T).toString(), 'the fill never exceeds what the cap retained');
  assert.equal(bigLaunch.launchUnusedAtoms, (600n * T).toString());
  const allUsers = polEpochBudget({ ...polBase(), userShareBps: 10000 });
  assert.equal(allUsers.operatorAllocationAtoms, '0');
  const noUsers = polEpochBudget({ ...polBase(), userShareBps: 0 });
  assert.equal(noUsers.userAllocationAtoms, '0');
});

test('ES11 E_app is monotone in contribution and in price while the respective term binds', () => {
  let previous = -1n;
  for (const c of [1n, 10n, 100n, 1000n]) {
    const e = BigInt(polEpochBudget({ ...polBase(), contributionAtoms: (c * U).toString() }).eAppAtoms);
    assert.ok(e >= previous, 'non-decreasing in C');
    previous = e;
  }
  let last = null;
  for (const p of [T / 5n, T / 4n, T / 2n, T]) {
    const r = polEpochBudget({ ...polBase(), marketReferencePriceScaled: p.toString() });
    assert.equal(r.bindingTerm, 'market');
    if (last !== null) assert.ok(BigInt(r.eAppAtoms) <= last, 'non-increasing in p while the market term binds');
    last = BigInt(r.eAppAtoms);
  }
  const flatA = polEpochBudget({ ...polBase(), appBudgetAtoms: (10n * T).toString(), marketReferencePriceScaled: (T / 5n).toString() });
  const flatB = polEpochBudget({ ...polBase(), appBudgetAtoms: (10n * T).toString(), marketReferencePriceScaled: (T / 10n).toString() });
  assert.equal(flatA.eAppAtoms, flatB.eAppAtoms, 'flat in p while the budget binds');
});

test('ES12 the PLAY comparison sums the v1.3 round caps and commitments over the epoch and stops at round 90', async () => {
  const vectors = JSON.parse(await readFile(new URL('./playpot-v13-vectors.json', import.meta.url), 'utf8'));
  const seasonBudgetAtoms = (BigInt(vectors.constants.genesisBudget) * T).toString();
  const base = {
    seasonBudgetAtoms, firstRoundId: 1, roundsPerEpoch: 30, grossTicketSalesAtoms: (3_000n * U).toString(),
    playRewardBps: 900, playPriceScaled: vectors.constants.p0Scaled, priceScale: T.toString(), stablecoinUnit: U.toString(), playUnit: T.toString(),
    rulesVersion: V13_RULES_VERSION,
  };
  const first = playEpochComparison(base);
  let capSum = 0n;
  let committed = 0n;
  for (let r = 1; r <= 30; r++) {
    const cap = roundCap({ seasonBudgetAtoms, genesisRoundId: r, rulesVersion: V13_RULES_VERSION }).roundCapAtoms;
    capSum += BigInt(cap);
    committed += BigInt(allocateRoundRewards({
      entries: [{ walletId: 'aggregate', eligibleAtoms: (100n * U).toString() }], roundCapAtoms: cap, rewardBasisPoints: 900,
      priceScaled: vectors.constants.p0Scaled, priceScale: T.toString(), stablecoinUnit: U.toString(), playUnit: T.toString(), rulesVersion: V13_RULES_VERSION,
    }).committedQuantityAtoms);
  }
  assert.equal(first.capSumAtoms, capSum.toString());
  const tiers = vectors.cases.find(c => c.id === 'H01').expected.tiers;
  assert.equal(first.capSumAtoms, (BigInt(tiers[0].fifteenRoundTotalAtoms) + BigInt(tiers[1].fifteenRoundTotalAtoms)).toString(), 'matches the independently generated H01 halving tiers');
  assert.equal(first.committedSumAtoms, committed.toString());
  assert.equal(first.roundsInGenesis, 30);
  assert.equal(first.roundsBeyondGenesis, 0);
  assert.equal(first.perRoundParticipationAtoms, (100n * U).toString());
  assert.ok(BigInt(first.committedSumAtoms) <= BigInt(first.capSumAtoms));
  const tail = playEpochComparison({ ...base, firstRoundId: 76 });
  assert.equal(tail.roundsInGenesis, 15);
  assert.equal(tail.roundsBeyondGenesis, 15, 'rounds after 90 are outside the v1.3 genesis domain');
  assert.equal(tail.lastRoundId, 105);
});

// ============ seat share ============

test('ES13 the V0.4 page-8 example reproduces exactly', () => {
  const hundred = seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 100, seatCap: 125, seatCounts: [1, 5, 10] });
  assert.deepEqual(hundred.rows.map(r => r.allocationAtoms), ['10', '50', '100']);
  assert.deepEqual(hundred.rows.map(r => r.shareBps), ['100', '500', '1000']);
  const dilute = seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 125, seatCap: 125, seatCounts: [5] });
  assert.equal(dilute.rows[0].allocationAtoms, '40');
  assert.equal(dilute.rows[0].shareBps, '400');
  assert.equal(hundred.rows[1].allocationAtCapAtoms, '40', 'the cap scenario is shown beside the current one');
  assert.equal(hundred.rows[1].shareAtCapBps, '400');
});

test('ES14 seat allocation identities: dust below active, monotone dilution, cap scenario never larger, guards', () => {
  const r = seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1007', activeSeats: 30, seatCap: 100, seatCounts: [1, 7, 30] });
  assert.equal(BigInt(r.perSeatAtoms) * 30n + BigInt(r.dustAtoms), 1007n);
  assert.ok(BigInt(r.dustAtoms) < 30n);
  assert.deepEqual(r.rows.map(x => x.allocationAtoms), ['33', '234', '1007'], 'floor(1007 * seats / 30), never rounded up');
  assert.deepEqual(r.rows.map(x => x.allocationAtCapAtoms), ['10', '70', '302'], 'floor(1007 * seats / 100)');
  assert.equal(r.rows[0].shareBps, '333');
  for (const row of r.rows) assert.ok(BigInt(row.allocationAtCapAtoms) <= BigInt(row.allocationAtoms));
  let previous = null;
  for (const active of [10, 20, 40, 80]) {
    const a = BigInt(seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '100000', activeSeats: active, seatCap: 100, seatCounts: [5] }).rows[0].allocationAtoms);
    if (previous !== null) assert.ok(a <= previous, 'more active seats, smaller allocation');
    previous = a;
  }
  const zero = seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 0, seatCap: 100, seatCounts: [0] });
  assert.equal(zero.weightZero, true);
  assert.equal(zero.perSeatAtoms, null);
  assert.equal(zero.rows[0].allocationAtoms, '0');
  assert.equal(zero.rows[0].shareBps, null);
  rejects(() => seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 101, seatCap: 100, seatCounts: [1] }), 'INVALID_SIMULATOR_INPUT');
  rejects(() => seatAllocation({ designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 10, seatCap: 100, seatCounts: [11] }), 'INVALID_SIMULATOR_INPUT');
});

test('ES15 the seat grid derives the partner budget from surplus and alpha in a fixed order', () => {
  const grid = seatShareGrid({
    designVersion: DESIGN_VERSION, seatCap: 5000, activeSeatsList: [100, 125],
    availableSurplusAtomsList: [(1_000n * U).toString(), (50_000n * U).toString()], alphaBpsList: [0, 4000], seatCounts: [1, 5],
  });
  assert.equal(grid.rows.length, 8);
  assert.equal(grid.rows[0].partnerBudgetAtoms, '0', 'alpha 0 gives nothing');
  assert.equal(grid.rows[2].partnerBudgetAtoms, ((1_000n * U * 4000n) / 10000n).toString(), 'alpha 40% of 1,000 U');
  assert.deepEqual(grid.rows.slice(0, 4).map(r => [r.availableSurplusAtoms, r.alphaBps, r.activeSeats]), [
    [(1_000n * U).toString(), 0, 100], [(1_000n * U).toString(), 0, 125], [(1_000n * U).toString(), 4000, 100], [(1_000n * U).toString(), 4000, 125],
  ]);
  for (const row of grid.rows) assert.equal(row.allocation.budgetValueAtoms, row.partnerBudgetAtoms);
});

// ============ report ============

test('ES16 runSimulation is deterministic, deep-frozen, exact-keyed and digests its parameters', async () => {
  const parameters = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  const a = runSimulation(parameters);
  const b = runSimulation(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  assert.deepEqual(a, b);
  assert.ok(deepFrozen(a));
  assert.deepEqual(Object.keys(a).sort(), ['designVersion', 'genesis', 'label', 'parametersDigest', 'pol', 'rulesVersion', 'schemaVersion', 'seats', 'simulatorVersion', 'status', 'units', 'unlock'].sort());
  assert.equal(a.parametersDigest, captureJson(parameters).digest);
  assert.equal(a.status, 'illustrative');
});

test('ES17 the Markdown report has exactly four tables, in order, with no Han text and no float formatting', async () => {
  const report = runSimulation(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  const markdown = renderMarkdown(report);
  const headings = markdown.split('\n').filter(line => line.startsWith('## Table '));
  assert.deepEqual(headings.map(h => h.slice(0, 11)), ['## Table 1.', '## Table 2.', '## Table 3.', '## Table 4.']);
  for (const heading of headings) {
    const section = markdown.slice(markdown.indexOf(heading));
    assert.match(section, /\n\|[^\n]+\|\n\|[- |:]+\|\n\|[^\n]+\|/, `${heading} has a header row and at least one data row`);
  }
  assert.doesNotMatch(markdown, /\p{Script=Han}/u);
  for (const line of markdown.split('\n').filter(l => l.startsWith('|'))) assert.doesNotMatch(line, /\d[eE][+-]\d/, 'no exponent formatting in table cells');
  assert.ok(markdown.includes(report.simulatorVersion) && markdown.includes(report.parametersDigest));
  assert.ok(markdown.includes('illustrative'));
});

test('ES18 the example parameter file renders identically on repeated runs', async () => {
  const text = await readFile(EXAMPLE, 'utf8');
  const one = renderMarkdown(runSimulation(JSON.parse(text)));
  const two = renderMarkdown(runSimulation(JSON.parse(text)));
  assert.equal(one, two);
  assert.ok(one.length > 2000, 'a substantive report');
});

test('ES19 malformed input is rejected without echoing it', async () => {
  const good = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  rejects(() => runSimulation({ ...good, extra: 1 }), 'INVALID_SIMULATOR_INPUT');
  const { label, ...missing } = good;
  rejects(() => runSimulation(missing), 'INVALID_SIMULATOR_INPUT');
  rejects(() => runSimulation({ ...good, designVersion: 'playpot-technical-plan-v0.3' }), 'UNSUPPORTED_DESIGN_VERSION');
  rejects(() => runSimulation({ ...good, rulesVersion: 'playpot-v1.2' }), 'UNSUPPORTED_RULES_VERSION');
  rejects(() => genesisCoverage({ ...genesisBase(), genesisSupplyAtoms: '-1' }), 'INVALID_SIMULATOR_INPUT');
  rejects(() => genesisCoverage({ ...genesisBase(), genesisSeats: 1.5 }), 'INVALID_SIMULATOR_INPUT');
  rejects(() => polEpochBudget({ ...polBase(), userShareBps: 10001 }), 'INVALID_SIMULATOR_INPUT');
  rejects(() => seatShareGrid({ designVersion: DESIGN_VERSION, seatCap: 100, activeSeatsList: Array.from({ length: 50 }, (_, i) => i), availableSurplusAtomsList: Array.from({ length: 50 }, () => '1'), alphaBpsList: [1, 2], seatCounts: [0] }), 'GRID_TOO_LARGE');
  assert.ok(label);
});

test('ES20 inputs are never mutated', async () => {
  const parameters = Object.freeze(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  const copy = JSON.parse(JSON.stringify(parameters));
  runSimulation(parameters);
  assert.deepEqual(parameters, copy);
  const seatInput = { designVersion: DESIGN_VERSION, budgetValueAtoms: '1000', activeSeats: 100, seatCap: 125, seatCounts: [1, 5, 10] };
  const snapshot = JSON.parse(JSON.stringify(seatInput));
  seatAllocation(seatInput);
  assert.deepEqual(seatInput, snapshot);
  const pol = polSensitivityGrid(JSON.parse(await readFile(EXAMPLE, 'utf8')).pol ? { ...JSON.parse(await readFile(EXAMPLE, 'utf8')).pol, designVersion: DESIGN_VERSION, rulesVersion: V13_RULES_VERSION, stablecoinUnit: U.toString(), potUnit: T.toString(), priceScale: T.toString() } : null);
  assert.ok(pol.rows.length > 1);
});
