/**
 * The economic simulation (V0.4 page 35's fourth acceptance layer) and page 39's fourth question.
 *
 * Three of the four acceptance layers have been delivered and re-delivered. This is the one that asks whether
 * the **economics** survive rather than whether the code does, and it had never been run.
 *
 * The frame is not a scenario: the source's "no new subscription, no new bond, no new buying" is the world
 * every scenario runs in, and it is enforced by having nowhere to put new money — there is no input field for any of the three. A model
 * that can be handed fresh capital will always survive, and that survival is not worth reporting.
 *
 * Integers throughout. No clock, no randomness, reproducible from the input alone.
 */
import { BPS, atoms, count, exact, invalid, label, mulDiv, requireDesignVersion, requireRulesVersion } from './shared';

export const STRESS_VERSION = 'platform-stress-v1';

/** The six scenarios the source names, in its own order, plus the combination of all of them. */
export const SCENARIOS = ['zero-revenue', 'lp-loss', 'price-fall', 'concentrated-unlock', 'seats-full', 'undeliverable-external'] as const;
export type Scenario = (typeof SCENARIOS)[number];
export const COMBINED = 'all-at-once';

export type StressWorld = Readonly<{
  designVersion: string;
  rulesVersion: string;
  /** Cash and qualified external assets. **Never** includes `$POT`, locked or otherwise. */
  cashAtoms: string;
  externalAssetsAtoms: string;
  /** Protocol-owned liquidity, and the part of it that is the `$POT` leg. The leg is not coverage. */
  lpValueAtoms: string;
  lpPotLegAtoms: string;
  /** What must be physically covered. */
  userPrincipalPotAtoms: string;
  confirmedObligationsAtoms: string;
  /** The price one whole `$POT` is valued at, at 1e18, for turning principal into an obligation. */
  potPriceScaled: string;
  /** The period's own figures. */
  revenueAtoms: string;
  approvedCostsAtoms: string;
  historicalLossAtoms: string;
  cashFloorAtoms: string;
  /** What the three competing claims would take, for page 39's fourth question. */
  partnerBudgetAtoms: string;
  buybackBudgetAtoms: string;
  retentionAtoms: string;
  /** Seats. `seatsLocked` is what has not yet unlocked; a concentrated unlock releases all of it at once. */
  seatsIssued: number;
  seatCap: number;
  seatsLocked: number;
  potPerSeatAtoms: string;
  /** How far each stress moves its figure, in basis points off. */
  lpLossBps: number;
  priceFallBps: number;
}>;

export type ScenarioResult = Readonly<{
  scenario: string;
  what: string;
  /** Everything that can actually pay. Locked `$POT` and the `$POT` LP leg are never in here. */
  coverAtoms: string;
  /** User principal valued at the scenario's price, plus confirmed obligations. */
  obligationAtoms: string;
  covered: boolean;
  /** Reported on its own line. Never netted into a total, and zero when there is none. */
  shortfallAtoms: string;
  /**
   * Cover over obligation, in basis points, as a string like every other figure here. `null` when nothing
   * is owed: there is no ratio then, and reporting 100% would be inventing one.
   */
  coverageBps: string | null;
  /** Floors at zero: a period that distributes nothing distributed nothing. */
  operatingDistributionAtoms: string;
  /** What the period was short of even reaching zero, on its own line. */
  operatingDeficitAtoms: string;
  /** Seats that could be sold into the market this period, at the scenario's assumption. */
  unlockedSeats: number;
}>;

export type BudgetFit = Readonly<{
  availableAtoms: string;
  partnerAtoms: string;
  buybackAtoms: string;
  retentionAtoms: string;
  requestedAtoms: string;
  fits: boolean;
  /** Named, not summed: a reader has to know which claim to cut. */
  doesNotFit: readonly string[];
  overByAtoms: string;
}>;

export type StressReport = Readonly<{
  version: string;
  frame: string;
  scenarios: readonly ScenarioResult[];
  budget: BudgetFit;
}>;

const FIELDS = [
  'designVersion', 'rulesVersion', 'cashAtoms', 'externalAssetsAtoms', 'lpValueAtoms', 'lpPotLegAtoms',
  'userPrincipalPotAtoms', 'confirmedObligationsAtoms', 'potPriceScaled', 'revenueAtoms', 'approvedCostsAtoms',
  'historicalLossAtoms', 'cashFloorAtoms', 'partnerBudgetAtoms', 'buybackBudgetAtoms', 'retentionAtoms',
  'seatsIssued', 'seatCap', 'seatsLocked', 'potPerSeatAtoms', 'lpLossBps', 'priceFallBps',
] as const;

const SCALE = BigInt(10) ** BigInt(18);
const MAX_SEATS = 1_000_000;

export function stressWorld(input: unknown): StressWorld {
  const row = exact(input, [...FIELDS], 'stress world');
  requireDesignVersion(row.designVersion);
  requireRulesVersion(row.rulesVersion);
  const seatsIssued = count(row.seatsIssued, 'seatsIssued', MAX_SEATS);
  const seatCap = count(row.seatCap, 'seatCap', MAX_SEATS);
  const seatsLocked = count(row.seatsLocked, 'seatsLocked', MAX_SEATS);
  if (seatsIssued > seatCap) invalid('seatsIssued');
  if (seatsLocked > seatsIssued) invalid('seatsLocked');
  const world = {
    designVersion: label(row.designVersion, 'designVersion'),
    rulesVersion: label(row.rulesVersion, 'rulesVersion'),
    cashAtoms: atoms(row.cashAtoms, 'cashAtoms').toString(),
    externalAssetsAtoms: atoms(row.externalAssetsAtoms, 'externalAssetsAtoms').toString(),
    lpValueAtoms: atoms(row.lpValueAtoms, 'lpValueAtoms').toString(),
    lpPotLegAtoms: atoms(row.lpPotLegAtoms, 'lpPotLegAtoms').toString(),
    userPrincipalPotAtoms: atoms(row.userPrincipalPotAtoms, 'userPrincipalPotAtoms').toString(),
    confirmedObligationsAtoms: atoms(row.confirmedObligationsAtoms, 'confirmedObligationsAtoms').toString(),
    potPriceScaled: atoms(row.potPriceScaled, 'potPriceScaled').toString(),
    revenueAtoms: atoms(row.revenueAtoms, 'revenueAtoms').toString(),
    approvedCostsAtoms: atoms(row.approvedCostsAtoms, 'approvedCostsAtoms').toString(),
    historicalLossAtoms: atoms(row.historicalLossAtoms, 'historicalLossAtoms').toString(),
    cashFloorAtoms: atoms(row.cashFloorAtoms, 'cashFloorAtoms').toString(),
    partnerBudgetAtoms: atoms(row.partnerBudgetAtoms, 'partnerBudgetAtoms').toString(),
    buybackBudgetAtoms: atoms(row.buybackBudgetAtoms, 'buybackBudgetAtoms').toString(),
    retentionAtoms: atoms(row.retentionAtoms, 'retentionAtoms').toString(),
    seatsIssued, seatCap, seatsLocked,
    potPerSeatAtoms: atoms(row.potPerSeatAtoms, 'potPerSeatAtoms').toString(),
    lpLossBps: count(row.lpLossBps, 'lpLossBps', 10_000),
    priceFallBps: count(row.priceFallBps, 'priceFallBps', 10_000),
  };
  // The `$POT` leg cannot be worth more than the liquidity it is part of.
  if (BigInt(world.lpPotLegAtoms) > BigInt(world.lpValueAtoms)) invalid('lpPotLegAtoms');
  return Object.freeze(world);
}

type Applied = Readonly<{ price: bigint; lpValue: bigint; lpLeg: bigint; revenue: bigint; external: bigint; unlocked: number; seatsIssued: number }>;

function applyScenarios(world: StressWorld, active: readonly Scenario[]): Applied {
  const on = (s: Scenario) => active.includes(s);
  const price = on('price-fall')
    ? mulDiv(BigInt(world.potPriceScaled), BPS - BigInt(world.priceFallBps), BPS)
    : BigInt(world.potPriceScaled);
  const lpValue = on('lp-loss')
    ? mulDiv(BigInt(world.lpValueAtoms), BPS - BigInt(world.lpLossBps), BPS)
    : BigInt(world.lpValueAtoms);
  // The leg shrinks with the pool it is in, and never exceeds it.
  const lpLeg = on('lp-loss')
    ? mulDiv(BigInt(world.lpPotLegAtoms), BPS - BigInt(world.lpLossBps), BPS)
    : BigInt(world.lpPotLegAtoms);
  return Object.freeze({
    price,
    lpValue,
    lpLeg,
    revenue: on('zero-revenue') ? BigInt(0) : BigInt(world.revenueAtoms),
    // Undeliverable means it does not count. Not haircut, not estimated: excluded.
    external: on('undeliverable-external') ? BigInt(0) : BigInt(world.externalAssetsAtoms),
    unlocked: on('concentrated-unlock') ? world.seatsLocked : 0,
    seatsIssued: on('seats-full') ? world.seatCap : world.seatsIssued,
  });
}

function resultFor(world: StressWorld, scenario: string, what: string, active: readonly Scenario[]): ScenarioResult {
  const a = applyScenarios(world, active);

  // The asset side. Locked `$POT` is not here and neither is the `$POT` leg of the protocol's own liquidity:
  // counting the token as backing for an obligation denominated in the token is the mistake the whole NAV
  // discipline exists to prevent, and locking changes when somebody can sell, not whether anybody is paid.
  const cover = BigInt(world.cashAtoms) + a.external + (a.lpValue - a.lpLeg);

  // The obligation side. A seats-full world has more seats, so more principal is owed.
  const principalPot = BigInt(world.userPrincipalPotAtoms)
    + BigInt(a.seatsIssued - world.seatsIssued) * BigInt(world.potPerSeatAtoms);
  const obligation = mulDiv(principalPot, a.price, SCALE) + BigInt(world.confirmedObligationsAtoms);

  const covered = cover >= obligation;
  const shortfall = covered ? BigInt(0) : obligation - cover;
  const coverageBps = obligation === BigInt(0) ? null : mulDiv(cover, BPS, obligation).toString();

  // The operating distribution floors at zero, and what it was short of reaching zero is its own figure.
  const spoken = BigInt(world.approvedCostsAtoms) + BigInt(world.historicalLossAtoms) + BigInt(world.cashFloorAtoms);
  const distribution = a.revenue > spoken ? a.revenue - spoken : BigInt(0);
  const deficit = a.revenue > spoken ? BigInt(0) : spoken - a.revenue;

  return Object.freeze({
    scenario, what,
    coverAtoms: cover.toString(),
    obligationAtoms: obligation.toString(),
    covered,
    shortfallAtoms: shortfall.toString(),
    coverageBps,
    operatingDistributionAtoms: distribution.toString(),
    operatingDeficitAtoms: deficit.toString(),
    unlockedSeats: a.unlocked,
  });
}

const WHAT: Readonly<Record<Scenario, string>> = Object.freeze({
  'zero-revenue': 'the period earns nothing',
  'lp-loss': 'the protocol’s own liquidity is worth less',
  'price-fall': 'the price the principal is valued at falls',
  'concentrated-unlock': 'every seat still locked unlocks in the same period',
  'seats-full': 'the cap is full, so the most principal that can be owed is owed',
  'undeliverable-external': 'external assets cannot be delivered, so they do not count',
});

/**
 * Page 39's fourth question: whether the partner budget is compatible with buybacks and retention.
 *
 * What does not fit is **named**. A single "over budget" figure leaves a reader to guess which claim to cut,
 * and the three are not interchangeable.
 */
export function budgetFit(world: StressWorld): BudgetFit {
  const spoken = BigInt(world.approvedCostsAtoms) + BigInt(world.historicalLossAtoms) + BigInt(world.cashFloorAtoms);
  const revenue = BigInt(world.revenueAtoms);
  const available = revenue > spoken ? revenue - spoken : BigInt(0);
  const claims: readonly (readonly [string, bigint])[] = [
    ['partner', BigInt(world.partnerBudgetAtoms)],
    ['buyback', BigInt(world.buybackBudgetAtoms)],
    ['retention', BigInt(world.retentionAtoms)],
  ];
  const requested = claims.reduce((sum, [, value]) => sum + value, BigInt(0));

  // Taken in the order the source funds them, so the one that runs out is the one that runs out.
  let left = available;
  const doesNotFit: string[] = [];
  for (const [name, value] of claims) {
    if (value <= left) { left -= value; continue; }
    doesNotFit.push(name);
    left = BigInt(0);
  }
  return Object.freeze({
    availableAtoms: available.toString(),
    partnerAtoms: world.partnerBudgetAtoms,
    buybackAtoms: world.buybackBudgetAtoms,
    retentionAtoms: world.retentionAtoms,
    requestedAtoms: requested.toString(),
    fits: doesNotFit.length === 0,
    doesNotFit: Object.freeze(doesNotFit),
    overByAtoms: (requested > available ? requested - available : BigInt(0)).toString(),
  });
}

export function stressReport(input: unknown): StressReport {
  const world = stressWorld(input);
  const rows: ScenarioResult[] = [
    resultFor(world, 'baseline', 'no new subscription, no new bond, no new buying', []),
  ];
  for (const scenario of SCENARIOS) rows.push(resultFor(world, scenario, WHAT[scenario], [scenario]));
  // Separately and then together: a model that survives each stress alone and fails their combination has not
  // been stress-tested, it has been reassured.
  rows.push(resultFor(world, COMBINED, 'every scenario at the same time', SCENARIOS));
  return Object.freeze({
    version: STRESS_VERSION,
    frame: 'no new subscription, no new bond, no new buying: there is no input for any of the three',
    scenarios: Object.freeze(rows),
    budget: budgetFit(world),
  });
}
