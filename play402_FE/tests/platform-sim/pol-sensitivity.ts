/**
 * Proof of Liquidity sensitivity (V0.4 p. 20) next to the Dailypot $PLAY budget (rules v1.3), side by side and
 * never merged: two unrelated tokens, two rewards, one qualified contribution.
 *
 *   C      = floor(gross * contributionRate / 10000)        (the protocol bucket; sponsorship never counts)
 *   E_app  = min(B_app, C * 50% / p, C * 25% / b)            p = max(market reference, b); missing -> paused
 *   dApp   = floor(E_app * cap), cap = 25% or 20% when affiliated; the retained part may be filled by the
 *            dApp launch sub-budget; the user share is u_i of what reaches Dailypot.
 */
import { allocateRoundRewards, roundCap } from '../../src/adapters/play-reward/index';
import { splitRoundCash } from '../../src/adapters/cash-split/index';
import {
  BPS, SIMULATOR_VERSION, V13_RULES_VERSION, atoms, count, exact, flag, freezeDeep, gridSize, invalid, list, maxOf,
  minOf, mulDiv, optionalAtoms, positiveAtoms, requireDesignVersion, requireRulesVersion,
} from './shared';

const CONTRIBUTION_FIELDS = ['grossTicketSalesAtoms', 'sponsorshipAtoms', 'contributionRateBps', 'rulesVersion'] as const;
const BUDGET_FIELDS = [
  'designVersion', 'contributionAtoms', 'stablecoinUnit', 'potUnit', 'priceScale', 'marketReferencePriceScaled', 'navScaled',
  'appBudgetAtoms', 'marketCapBps', 'navCapBps', 'singleDappCapBps', 'affiliatedCapBps', 'dailypotAffiliated', 'launchBudgetAtoms',
  'userShareBps',
] as const;
const PLAY_FIELDS = [
  'seasonBudgetAtoms', 'firstRoundId', 'roundsPerEpoch', 'grossTicketSalesAtoms', 'playRewardBps', 'playPriceScaled', 'priceScale',
  'stablecoinUnit', 'playUnit', 'rulesVersion',
] as const;
const GRID_FIELDS = [
  'designVersion', 'rulesVersion', 'sponsorshipAtoms', 'contributionRateBps', 'stablecoinUnit', 'potUnit', 'priceScale',
  'grossTicketSalesAtomsList', 'marketReferencePriceScaledList', 'navScaledList', 'appBudgetAtomsList', 'marketCapBps', 'navCapBps',
  'singleDappCapBps', 'affiliatedCapBps', 'dailypotAffiliated', 'launchBudgetAtoms', 'userShareBps', 'play',
] as const;
const GRID_PLAY_FIELDS = ['seasonBudgetAtoms', 'firstRoundId', 'roundsPerEpoch', 'playRewardBps', 'playPriceScaled', 'playUnit'] as const;
const GENESIS_ROUNDS = 90;

export type QualifiedContribution = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-qualified-contribution';
  grossTicketSalesAtoms: string;
  sponsorshipAtoms: string;
  v13ProtocolShareAtoms: string;
  jackpotTotalAtoms: string;
  contributionRateBps: number;
  qualifiedContributionAtoms: string;
  differenceAtoms: string;
  sponsorshipCounted: false;
}>;

export type PolEpochBudget = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-pol-epoch-budget';
  status: 'computed' | 'paused';
  pauseReason: null | 'market-price-unavailable' | 'nav-unavailable';
  contributionAtoms: string;
  marketReferencePriceScaled: string | null;
  effectivePriceScaled: string | null;
  navScaled: string | null;
  marketTermAtoms: string;
  navTermAtoms: string;
  appBudgetAtoms: string;
  eAppAtoms: string;
  bindingTerm: 'budget' | 'nav' | 'market' | 'paused';
  effectiveCapBps: number;
  dappRewardAtoms: string;
  capRetainedAtoms: string;
  launchFillAtoms: string;
  launchUnusedAtoms: string;
  totalToDailypotAtoms: string;
  userAllocationAtoms: string;
  operatorAllocationAtoms: string;
}>;

export type PlayEpochComparison = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-play-epoch-comparison';
  firstRoundId: number;
  lastRoundId: number;
  roundsInGenesis: number;
  roundsBeyondGenesis: number;
  perRoundParticipationAtoms: string;
  capSumAtoms: string;
  committedSumAtoms: string;
  capAppliedRounds: number;
}>;

export type PolSensitivityGrid = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-pol-sensitivity-grid';
  rows: readonly Readonly<{ contribution: QualifiedContribution; budget: PolEpochBudget; play: PlayEpochComparison }>[];
}>;

export function qualifiedContribution(input: unknown): QualifiedContribution {
  const data = exact(input, CONTRIBUTION_FIELDS, 'qualified contribution input');
  requireRulesVersion(data.rulesVersion);
  const gross = atoms(data.grossTicketSalesAtoms, 'grossTicketSalesAtoms');
  const sponsorship = atoms(data.sponsorshipAtoms, 'sponsorshipAtoms');
  const rate = count(data.contributionRateBps, 'contributionRateBps', 10000);
  const split = splitRoundCash({ participationAtoms: gross.toString(), sponsorshipAtoms: sponsorship.toString(), rulesVersion: V13_RULES_VERSION });
  const qualified = mulDiv(gross, BigInt(rate), BPS);
  const v13 = BigInt(split.protocolAtoms);
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-qualified-contribution' as const,
    grossTicketSalesAtoms: gross.toString(),
    sponsorshipAtoms: sponsorship.toString(),
    v13ProtocolShareAtoms: split.protocolAtoms,
    jackpotTotalAtoms: split.jackpotTotalAtoms,
    contributionRateBps: rate,
    qualifiedContributionAtoms: qualified.toString(),
    differenceAtoms: (v13 > qualified ? v13 - qualified : qualified - v13).toString(),
    sponsorshipCounted: false as const,
  });
}

export function polEpochBudget(input: unknown): PolEpochBudget {
  const data = exact(input, BUDGET_FIELDS, 'pol epoch budget input');
  requireDesignVersion(data.designVersion);
  const contribution = atoms(data.contributionAtoms, 'contributionAtoms');
  const stableUnit = positiveAtoms(data.stablecoinUnit, 'stablecoinUnit');
  const potUnit = positiveAtoms(data.potUnit, 'potUnit');
  const priceScale = positiveAtoms(data.priceScale, 'priceScale');
  const market = optionalAtoms(data.marketReferencePriceScaled, 'marketReferencePriceScaled');
  const nav = optionalAtoms(data.navScaled, 'navScaled');
  const appBudget = atoms(data.appBudgetAtoms, 'appBudgetAtoms');
  const marketCap = count(data.marketCapBps, 'marketCapBps', 10000);
  const navCap = count(data.navCapBps, 'navCapBps', 10000);
  const singleCap = count(data.singleDappCapBps, 'singleDappCapBps', 10000);
  const affiliatedCap = count(data.affiliatedCapBps, 'affiliatedCapBps', 10000);
  const affiliated = flag(data.dailypotAffiliated, 'dailypotAffiliated');
  const launchBudget = atoms(data.launchBudgetAtoms, 'launchBudgetAtoms');
  const userShare = count(data.userShareBps, 'userShareBps', 10000);
  const effectiveCap = affiliated && affiliatedCap < singleCap ? affiliatedCap : singleCap;

  const paused = (reason: 'market-price-unavailable' | 'nav-unavailable'): PolEpochBudget => freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-pol-epoch-budget' as const,
    status: 'paused' as const,
    pauseReason: reason,
    contributionAtoms: contribution.toString(),
    marketReferencePriceScaled: market === null ? null : market.toString(),
    effectivePriceScaled: null,
    navScaled: nav === null ? null : nav.toString(),
    marketTermAtoms: '0',
    navTermAtoms: '0',
    appBudgetAtoms: appBudget.toString(),
    eAppAtoms: '0',
    bindingTerm: 'paused' as const,
    effectiveCapBps: effectiveCap,
    dappRewardAtoms: '0',
    capRetainedAtoms: '0',
    launchFillAtoms: '0',
    launchUnusedAtoms: launchBudget.toString(),
    totalToDailypotAtoms: '0',
    userAllocationAtoms: '0',
    operatorAllocationAtoms: '0',
  });
  if (market === null) return paused('market-price-unavailable');
  if (nav === null) return paused('nav-unavailable');

  const price = maxOf(market, nav);
  // C * capBps/10000 (in U) converted to POT at the price: C * cap * priceScale * potUnit / (10000 * stableUnit * price)
  const marketTerm = mulDiv(contribution * BigInt(marketCap) * priceScale, potUnit, BPS * stableUnit * price);
  const navTerm = mulDiv(contribution * BigInt(navCap) * priceScale, potUnit, BPS * stableUnit * nav);
  const eApp = minOf(appBudget, marketTerm, navTerm);
  const bindingTerm = eApp === appBudget ? 'budget' : eApp === navTerm ? 'nav' : 'market';
  const dappReward = mulDiv(eApp, BigInt(effectiveCap), BPS);
  const capRetained = eApp - dappReward;
  const launchFill = minOf(capRetained, launchBudget);
  const total = dappReward + launchFill;
  const userAllocation = mulDiv(total, BigInt(userShare), BPS);
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-pol-epoch-budget' as const,
    status: 'computed' as const,
    pauseReason: null,
    contributionAtoms: contribution.toString(),
    marketReferencePriceScaled: market.toString(),
    effectivePriceScaled: price.toString(),
    navScaled: nav.toString(),
    marketTermAtoms: marketTerm.toString(),
    navTermAtoms: navTerm.toString(),
    appBudgetAtoms: appBudget.toString(),
    eAppAtoms: eApp.toString(),
    bindingTerm,
    effectiveCapBps: effectiveCap,
    dappRewardAtoms: dappReward.toString(),
    capRetainedAtoms: capRetained.toString(),
    launchFillAtoms: launchFill.toString(),
    launchUnusedAtoms: (launchBudget - launchFill).toString(),
    totalToDailypotAtoms: total.toString(),
    userAllocationAtoms: userAllocation.toString(),
    operatorAllocationAtoms: (total - userAllocation).toString(),
  });
}

/** The $PLAY side over the same period, using the v1.3 calculators as the oracle; rounds after 90 are out of domain. */
export function playEpochComparison(input: unknown): PlayEpochComparison {
  const data = exact(input, PLAY_FIELDS, 'play epoch comparison input');
  requireRulesVersion(data.rulesVersion);
  const seasonBudget = atoms(data.seasonBudgetAtoms, 'seasonBudgetAtoms');
  const firstRoundId = count(data.firstRoundId, 'firstRoundId', 100_000);
  if (firstRoundId === 0) return invalid('firstRoundId');
  const rounds = count(data.roundsPerEpoch, 'roundsPerEpoch', 366);
  if (rounds === 0) return invalid('roundsPerEpoch');
  const gross = atoms(data.grossTicketSalesAtoms, 'grossTicketSalesAtoms');
  const playRewardBps = count(data.playRewardBps, 'playRewardBps', 10000);
  if (playRewardBps === 0) return invalid('playRewardBps');
  const priceScaled = positiveAtoms(data.playPriceScaled, 'playPriceScaled');
  const priceScale = positiveAtoms(data.priceScale, 'priceScale');
  const stableUnit = positiveAtoms(data.stablecoinUnit, 'stablecoinUnit');
  const playUnit = positiveAtoms(data.playUnit, 'playUnit');
  const perRound = gross / BigInt(rounds);
  let capSum = BigInt(0);
  let committedSum = BigInt(0);
  let capApplied = 0;
  let inGenesis = 0;
  let beyond = 0;
  const lastRoundId = firstRoundId + rounds - 1;
  for (let round = firstRoundId; round <= lastRoundId; round++) {
    if (round > GENESIS_ROUNDS) {
      beyond++;
      continue;
    }
    inGenesis++;
    const cap = roundCap({ seasonBudgetAtoms: seasonBudget.toString(), genesisRoundId: round, rulesVersion: V13_RULES_VERSION });
    const allocation = allocateRoundRewards({
      entries: [{ walletId: 'aggregate', eligibleAtoms: perRound.toString() }],
      roundCapAtoms: cap.roundCapAtoms,
      rewardBasisPoints: playRewardBps,
      priceScaled: priceScaled.toString(),
      priceScale: priceScale.toString(),
      stablecoinUnit: stableUnit.toString(),
      playUnit: playUnit.toString(),
      rulesVersion: V13_RULES_VERSION,
    });
    capSum += BigInt(cap.roundCapAtoms);
    committedSum += BigInt(allocation.committedQuantityAtoms);
    if (allocation.capApplied) capApplied++;
  }
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-play-epoch-comparison' as const,
    firstRoundId,
    lastRoundId,
    roundsInGenesis: inGenesis,
    roundsBeyondGenesis: beyond,
    perRoundParticipationAtoms: perRound.toString(),
    capSumAtoms: capSum.toString(),
    committedSumAtoms: committedSum.toString(),
    capAppliedRounds: capApplied,
  });
}

/** Axes: gross sales (outer), market price, NAV, B_app (inner). */
export function polSensitivityGrid(input: unknown): PolSensitivityGrid {
  const data = exact(input, GRID_FIELDS, 'pol sensitivity grid input');
  requireDesignVersion(data.designVersion);
  requireRulesVersion(data.rulesVersion);
  const play = exact(data.play, GRID_PLAY_FIELDS, 'play');
  const grossList = list(data.grossTicketSalesAtomsList, 'grossTicketSalesAtomsList', item => atoms(item, 'grossTicketSalesAtomsList'));
  const marketList = list(data.marketReferencePriceScaledList, 'marketReferencePriceScaledList', item => optionalAtoms(item, 'marketReferencePriceScaledList'));
  const navList = list(data.navScaledList, 'navScaledList', item => optionalAtoms(item, 'navScaledList'));
  const budgetList = list(data.appBudgetAtomsList, 'appBudgetAtomsList', item => atoms(item, 'appBudgetAtomsList'));
  gridSize(grossList, marketList, navList, budgetList);
  const rows = [];
  for (const gross of grossList) {
    const contribution = qualifiedContribution({
      grossTicketSalesAtoms: gross.toString(),
      sponsorshipAtoms: data.sponsorshipAtoms,
      contributionRateBps: data.contributionRateBps,
      rulesVersion: data.rulesVersion,
    });
    const playSide = playEpochComparison({
      seasonBudgetAtoms: play.seasonBudgetAtoms,
      firstRoundId: play.firstRoundId,
      roundsPerEpoch: play.roundsPerEpoch,
      grossTicketSalesAtoms: gross.toString(),
      playRewardBps: play.playRewardBps,
      playPriceScaled: play.playPriceScaled,
      priceScale: data.priceScale,
      stablecoinUnit: data.stablecoinUnit,
      playUnit: play.playUnit,
      rulesVersion: data.rulesVersion,
    });
    for (const market of marketList) {
      for (const nav of navList) {
        for (const appBudget of budgetList) {
          const budget = polEpochBudget({
            designVersion: data.designVersion,
            contributionAtoms: contribution.qualifiedContributionAtoms,
            stablecoinUnit: data.stablecoinUnit,
            potUnit: data.potUnit,
            priceScale: data.priceScale,
            marketReferencePriceScaled: market === null ? null : market.toString(),
            navScaled: nav === null ? null : nav.toString(),
            appBudgetAtoms: appBudget.toString(),
            marketCapBps: data.marketCapBps,
            navCapBps: data.navCapBps,
            singleDappCapBps: data.singleDappCapBps,
            affiliatedCapBps: data.affiliatedCapBps,
            dailypotAffiliated: data.dailypotAffiliated,
            launchBudgetAtoms: data.launchBudgetAtoms,
            userShareBps: data.userShareBps,
          });
          rows.push({ contribution, budget, play: playSide });
        }
      }
    }
  }
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-pol-sensitivity-grid' as const,
    rows,
  });
}
