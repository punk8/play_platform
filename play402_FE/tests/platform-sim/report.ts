/**
 * Runs the four simulations from one parameter file and renders the four tables. The parameter digest is
 * printed so a design document can cite a table row and anyone can re-run the same file.
 */
import { captureJson } from '../../src/adapters/mock/values';
import { genesisCoverageGrid, type GenesisCoverageGrid } from './genesis-coverage';
import { polSensitivityGrid, type PolSensitivityGrid } from './pol-sensitivity';
import { seatShareGrid, type SeatShareGrid } from './seat-share';
import {
  DESIGN_VERSION, SIMULATOR_VERSION, V13_RULES_VERSION, decimal, exact, freezeDeep, invalid, label, percent, positiveAtoms,
  requireDesignVersion, requireRulesVersion,
} from './shared';
import { unlockPressureCurve, type UnlockPressureCurve } from './unlock-pressure';

const PARAMETER_FIELDS = ['schemaVersion', 'status', 'label', 'designVersion', 'rulesVersion', 'units', 'genesis', 'unlock', 'pol', 'seats'] as const;
const UNIT_FIELDS = ['stablecoinUnit', 'potUnit', 'playUnit', 'priceScale', 'ethUnit'] as const;
const GENESIS_FIELDS = [
  'genesisSupplyAtoms', 'maxSupplyEffectiveAtoms', 'seatPotAtomsList', 'genesisSeatsList', 'initialLpPotAtoms', 'rewardReserve',
  'teamAllocationAtoms', 'protocolInventoryAtoms', 'monthlyCapBps',
] as const;
const UNLOCK_FIELDS = [
  'epochDays', 'minLockDays', 'exitCooldownDays', 'seatPotAtoms', 'horizonEpochs', 'cohorts', 'teamVesting', 'otherUnlocks', 'lpPotAtoms',
  'lpEthWei', 'ethUsdScaledList',
] as const;
const POL_FIELDS = [
  'sponsorshipAtoms', 'contributionRateBps', 'grossTicketSalesAtomsList', 'marketReferencePriceScaledList', 'navScaledList',
  'appBudgetAtomsList', 'marketCapBps', 'navCapBps', 'singleDappCapBps', 'affiliatedCapBps', 'dailypotAffiliated', 'launchBudgetAtoms',
  'userShareBps', 'play',
] as const;
const SEAT_FIELDS = ['seatCap', 'activeSeatsList', 'availableSurplusAtomsList', 'alphaBpsList', 'seatCounts'] as const;

export type SimulationReport = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  designVersion: typeof DESIGN_VERSION;
  rulesVersion: typeof V13_RULES_VERSION;
  status: 'illustrative';
  label: string;
  parametersDigest: string;
  units: Readonly<{ stableDecimals: number; potDecimals: number; playDecimals: number; priceDecimals: number; ethDecimals: number }>;
  genesis: GenesisCoverageGrid;
  unlock: UnlockPressureCurve;
  pol: PolSensitivityGrid;
  seats: SeatShareGrid;
}>;

/** A unit must be an exact power of ten; returns its decimals. */
function unitDecimals(value: bigint, field: string): number {
  let decimals = 0;
  let remaining = value;
  while (remaining % BigInt(10) === BigInt(0) && remaining > BigInt(1)) {
    remaining /= BigInt(10);
    decimals++;
  }
  if (remaining !== BigInt(1)) return invalid(field);
  return decimals;
}

function pick(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = source[field];
  return out;
}

export function runSimulation(parameters: unknown): SimulationReport {
  const data = exact(parameters, PARAMETER_FIELDS, 'simulation parameters');
  if (data.schemaVersion !== 1) return invalid('schemaVersion');
  if (data.status !== 'illustrative') return invalid('status');
  const name = label(data.label, 'label');
  requireDesignVersion(data.designVersion);
  requireRulesVersion(data.rulesVersion);
  const units = exact(data.units, UNIT_FIELDS, 'units');
  const stable = positiveAtoms(units.stablecoinUnit, 'stablecoinUnit');
  const pot = positiveAtoms(units.potUnit, 'potUnit');
  const play = positiveAtoms(units.playUnit, 'playUnit');
  const price = positiveAtoms(units.priceScale, 'priceScale');
  const eth = positiveAtoms(units.ethUnit, 'ethUnit');
  const genesisInput = exact(data.genesis, GENESIS_FIELDS, 'genesis');
  const unlockInput = exact(data.unlock, UNLOCK_FIELDS, 'unlock');
  const polInput = exact(data.pol, POL_FIELDS, 'pol');
  const seatInput = exact(data.seats, SEAT_FIELDS, 'seats');
  const playSection = exact(polInput.play, ['seasonBudgetAtoms', 'firstRoundId', 'roundsPerEpoch', 'playRewardBps', 'playPriceScaled', 'playUnit'], 'play');
  if (playSection.playUnit !== units.playUnit) return invalid('playUnit');
  const digest = captureJson(parameters).digest;

  const genesis = genesisCoverageGrid({ designVersion: data.designVersion, ...pick(genesisInput, GENESIS_FIELDS) });
  const unlock = unlockPressureCurve({
    designVersion: data.designVersion, ethUnit: units.ethUnit, priceScale: units.priceScale, ...pick(unlockInput, UNLOCK_FIELDS),
  });
  const pol = polSensitivityGrid({
    designVersion: data.designVersion,
    rulesVersion: data.rulesVersion,
    stablecoinUnit: units.stablecoinUnit,
    potUnit: units.potUnit,
    priceScale: units.priceScale,
    ...pick(polInput, POL_FIELDS),
  });
  const seats = seatShareGrid({ designVersion: data.designVersion, ...pick(seatInput, SEAT_FIELDS) });

  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    designVersion: DESIGN_VERSION,
    rulesVersion: V13_RULES_VERSION,
    status: 'illustrative' as const,
    label: name,
    parametersDigest: digest,
    units: {
      stableDecimals: unitDecimals(stable, 'stablecoinUnit'),
      potDecimals: unitDecimals(pot, 'potUnit'),
      playDecimals: unitDecimals(play, 'playUnit'),
      priceDecimals: unitDecimals(price, 'priceScale'),
      ethDecimals: unitDecimals(eth, 'ethUnit'),
    },
    genesis,
    unlock,
    pol,
    seats,
  });
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

export function renderMarkdown(report: SimulationReport): string {
  const u = report.units;
  const pot = (value: string) => decimal(value, u.potDecimals);
  const usd = (value: string) => decimal(value, u.stableDecimals);
  const price = (value: string | null) => (value === null ? 'n/a' : decimal(value, u.priceDecimals));
  const play = (value: string) => decimal(value, u.playDecimals);
  const eth = (value: string | null) => (value === null ? 'n/a' : decimal(value, u.ethDecimals));
  const maybe = (value: string | null) => (value === null ? 'n/a' : value);
  const out: string[] = [];
  out.push('# Playpot platform economic simulation (K0-3)');
  out.push('');
  out.push(`Simulator: ${report.simulatorVersion} - Design: ${report.designVersion} - Rules: ${report.rulesVersion}`);
  out.push(`Parameters digest: ${report.parametersDigest}`);
  out.push(`Label: ${report.label}`);
  out.push('Status: illustrative. Every value is a range or an example, not a decision: D-K2, D-K3, D-K4 and D-K6 remain open.');
  out.push('Rules printed with the numbers: E_app = min(B_app, C*50%/p, C*25%/b) with p = max(market, b); ties resolve budget > nav > market; a missing or zero market price or NAV pauses new confirmations (E_app = 0). All divisions floor.');
  out.push('');
  out.push('## Table 1. Genesis inventory coverage (V0.4 p. 19)');
  out.push('');
  out.push(table(
    ['K (POT per seat)', 'N_genesis', 'Sale principal', 'Initial LP POT', 'Reward reserve', 'Team', 'Protocol inventory', 'Committed', 'Genesis supply', 'Covered', 'Slack', 'Shortfall', 'Bond room', 'Monthly reward cap', 'PoL epochs at cap'],
    report.genesis.rows.map(r => [
      pot(r.seatPotAtoms), String(r.genesisSeats), pot(r.salePrincipalAtoms), pot(r.initialLpPotAtoms), pot(r.rewardReserveAtoms), pot(r.teamAllocationAtoms),
      pot(r.protocolInventoryAtoms), pot(r.committedAtoms), pot(r.genesisSupplyAtoms), r.covered ? 'yes' : 'NO', pot(r.slackAtoms), pot(r.shortfallAtoms),
      pot(r.bondRoomAtoms), pot(r.monthlyRewardCapAtoms), maybe(r.polBudgetEpochsAtCap),
    ]),
  ));
  out.push('');
  out.push(`## Table 2. Unlock sell-pressure curve (V0.4 pp. 10, 22): L = ${report.unlock.minLockDays} days, T_exit = ${report.unlock.exitCooldownDays} days, epoch = ${report.unlock.epochDays} days, pool ${pot(report.unlock.lpPotAtoms)} POT / ${eth(report.unlock.lpEthWei)} ETH`);
  out.push('');
  const usdHeaders = report.unlock.rows.length > 0 ? report.unlock.rows[0].dumpUsdScaledList.map((_, i) => `Dump USD @ price ${i + 1}`) : [];
  out.push(table(
    ['Epoch', 'Seats withdrawable', 'Seat principal', 'Seat sellable', 'Team vested', 'Other unlocks', 'New sellable', 'Cumulative', 'New vs LP', 'Cumulative vs LP', 'Dump ETH out', 'Price after dump', ...usdHeaders],
    report.unlock.rows.map(r => [
      String(r.epoch), String(r.seatsWithdrawable), pot(r.seatPrincipalAtoms), pot(r.seatSellableAtoms), pot(r.teamVestedAtoms), pot(r.otherAtoms), pot(r.newSellableAtoms),
      pot(r.cumulativeSellableAtoms), percent(r.newVsLpPotBps), percent(r.cumulativeVsLpPotBps), eth(r.dumpEthOutWei), percent(r.dumpPriceAfterBps),
      ...r.dumpUsdScaledList.map(v => (v === null ? 'n/a' : decimal(v, u.priceDecimals))),
    ]),
  ));
  out.push('');
  out.push(`Total sellable inside the horizon: ${pot(report.unlock.totalSellableAtoms)} POT; beyond the horizon: ${pot(report.unlock.beyondHorizonAtoms)} POT.`);
  out.push('');
  out.push('## Table 3. Proof of Liquidity sensitivity (V0.4 p. 20) beside the Dailypot PLAY budget (rules v1.3)');
  out.push('');
  out.push(table(
    ['Gross sales (U)', 'C (U)', 'v1.3 protocol share (U)', 'Market p', 'NAV b', 'B_app (POT)', 'Status', 'E_app (POT)', 'Binding', 'Cap', 'dApp reward', 'Cap retained', 'Launch fill', 'To Dailypot', 'Users', 'Operator', 'PLAY cap sum', 'PLAY committed'],
    report.pol.rows.map(r => [
      usd(r.contribution.grossTicketSalesAtoms), usd(r.contribution.qualifiedContributionAtoms), usd(r.contribution.v13ProtocolShareAtoms),
      price(r.budget.marketReferencePriceScaled), price(r.budget.navScaled), pot(r.budget.appBudgetAtoms), r.budget.status, pot(r.budget.eAppAtoms),
      r.budget.bindingTerm, percent(String(r.budget.effectiveCapBps)), pot(r.budget.dappRewardAtoms), pot(r.budget.capRetainedAtoms), pot(r.budget.launchFillAtoms),
      pot(r.budget.totalToDailypotAtoms), pot(r.budget.userAllocationAtoms), pot(r.budget.operatorAllocationAtoms), play(r.play.capSumAtoms), play(r.play.committedSumAtoms),
    ]),
  ));
  out.push('');
  out.push('## Table 4. Seat share (V0.4 p. 8): allocation = floor(Q * seats / active seats), with the cap scenario beside it');
  out.push('');
  const seatCounts = report.seats.rows.length > 0 ? report.seats.rows.reduce((longest, r) => (r.allocation.rows.length > longest.length ? r.allocation.rows.map(x => x.seats) : longest), [] as number[]) : [];
  out.push(table(
    ['F_available (U)', 'alpha', 'Active seats', 'Partner budget (U)', 'Per seat', ...seatCounts.map(n => `${n} seat(s): now / at cap`)],
    report.seats.rows.map(r => [
      usd(r.availableSurplusAtoms), percent(String(r.alphaBps)), String(r.activeSeats), usd(r.partnerBudgetAtoms), maybe(r.allocation.perSeatAtoms === null ? null : usd(r.allocation.perSeatAtoms)),
      ...seatCounts.map(n => {
        const row = r.allocation.rows.find(x => x.seats === n);
        return row === undefined ? 'n/a' : `${usd(row.allocationAtoms)} (${percent(row.shareBps)}) / ${usd(row.allocationAtCapAtoms)} (${percent(row.shareAtCapBps)})`;
      }),
    ]),
  ));
  out.push('');
  return `${out.join('\n')}\n`;
}
