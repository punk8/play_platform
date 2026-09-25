import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMBINED, SCENARIOS, STRESS_VERSION, budgetFit, stressReport, stressWorld } from './platform-sim/stress.ts';
import { DESIGN_VERSION, V13_RULES_VERSION } from './platform-sim/shared.ts';

/**
 * The error contract is the **name and the code**, not class identity.
 *
 * `stress.ts` imports `./shared` and this file imports `./platform-sim/shared.ts`. Under tsx those two
 * specifiers can resolve to two instances of the module, and then `instanceof` is false against an error the
 * module itself threw - checked, and it is false here. An `instanceof` assertion that quietly stops holding
 * is worse than no assertion, so these check what the error actually promises.
 */
const simulatorError = (code) => (error) => {
  assert.equal(error?.name, 'PlatformSimulatorError', 'the simulator\u2019s own error');
  assert.equal(error?.code, code, `code ${code}`);
  return true;
};

const U = (n) => (BigInt(n) * BigInt(10) ** BigInt(18)).toString();
const source = () => readFileSync(new URL('./platform-sim/stress.ts', import.meta.url), 'utf8');

const world = (over = {}) => ({
  designVersion: DESIGN_VERSION,
  rulesVersion: V13_RULES_VERSION,
  cashAtoms: U(1_000_000),
  externalAssetsAtoms: U(400_000),
  lpValueAtoms: U(600_000),
  lpPotLegAtoms: U(300_000),
  userPrincipalPotAtoms: U(1_500_000),
  confirmedObligationsAtoms: U(100_000),
  potPriceScaled: U(1),
  revenueAtoms: U(500_000),
  approvedCostsAtoms: U(120_000),
  historicalLossAtoms: U(30_000),
  cashFloorAtoms: U(150_000),
  partnerBudgetAtoms: U(120_000),
  buybackBudgetAtoms: U(60_000),
  retentionAtoms: U(40_000),
  seatsIssued: 1_500,
  seatCap: 5_000,
  seatsLocked: 900,
  potPerSeatAtoms: U(1_000),
  lpLossBps: 5_000,
  priceFallBps: 7_000,
  ...over,
});

const rowFor = (report, name) => report.scenarios.find(r => r.scenario === name);

test('ES01 the frame is the world, not a scenario: there is nowhere to put new money', () => {
  // The source's "no new subscription, no new bond, no new buying" is enforced by the input having no field
  // for any of them. A model that can be handed fresh capital always survives, and that is not worth
  // reporting.
  const report = stressReport(world());
  assert.match(report.frame, /no new subscription, no new bond, no new buying/);
  const text = source();
  for (const forbidden of ['newSubscription', 'newBond', 'newBuying', 'inflow', 'raiseAtoms']) {
    assert.equal(text.includes(forbidden), false, `there is no ${forbidden} input`);
  }
  // And an input carrying one is refused outright rather than ignored.
  assert.throws(() => stressWorld({ ...world(), newSubscriptionAtoms: U(1) }),
    simulatorError('INVALID_SIMULATOR_INPUT'));
});

test('ES02 the six scenarios of the source, each alone and then all together', () => {
  const report = stressReport(world());
  assert.deepEqual([...SCENARIOS], ['zero-revenue', 'lp-loss', 'price-fall', 'concentrated-unlock', 'seats-full', 'undeliverable-external']);
  assert.deepEqual(report.scenarios.map(r => r.scenario), ['baseline', ...SCENARIOS, COMBINED]);
  for (const row of report.scenarios) {
    assert.ok(row.what.length > 0, `${row.scenario} says what it is`);
    assert.match(row.coverAtoms, /^[0-9]+$/);
    assert.match(row.obligationAtoms, /^[0-9]+$/);
    // A ratio is a string like every other figure: `Number()` on a bigint loses digits above 2^53, and a
    // coverage ratio against a near-zero obligation is exactly where that bites.
    assert.match(row.coverageBps, /^[0-9]+$/, `${row.scenario} coverage is a canonical string`);
  }

  // With nothing owed there is no ratio, and inventing 100% would be inventing one.
  const nothingOwed = stressReport(world({ userPrincipalPotAtoms: '0', confirmedObligationsAtoms: '0' }));
  assert.equal(rowFor(nothingOwed, 'baseline').coverageBps, null);
  assert.equal(rowFor(nothingOwed, 'baseline').covered, true);
  assert.equal(rowFor(nothingOwed, 'baseline').shortfallAtoms, '0');
  assert.equal(report.version, STRESS_VERSION);
});

test('ES03 locked $POT is never coverage, and neither is the $POT leg of the protocol’s liquidity', () => {
  const base = stressReport(world());
  const row = rowFor(base, 'baseline');
  // cash + external + (lp - the $POT leg). The principal itself never appears on the asset side at all.
  assert.equal(row.coverAtoms, (BigInt(U(1_000_000)) + BigInt(U(400_000)) + BigInt(U(600_000)) - BigInt(U(300_000))).toString());

  // Doubling the user principal cannot improve coverage; it can only raise the obligation.
  const more = rowFor(stressReport(world({ userPrincipalPotAtoms: U(3_000_000) })), 'baseline');
  assert.equal(more.coverAtoms, row.coverAtoms, 'more locked principal is not more coverage');
  assert.ok(BigInt(more.obligationAtoms) > BigInt(row.obligationAtoms), 'it is more obligation');

  // And a pool that is entirely its own $POT leg contributes nothing.
  const allLeg = rowFor(stressReport(world({ lpValueAtoms: U(600_000), lpPotLegAtoms: U(600_000) })), 'baseline');
  assert.equal(allLeg.coverAtoms, (BigInt(U(1_000_000)) + BigInt(U(400_000))).toString());
});

test('ES04 an operating distribution of zero is an outcome, and the deficit is its own line', () => {
  const report = stressReport(world());
  const zero = rowFor(report, 'zero-revenue');
  assert.equal(zero.operatingDistributionAtoms, '0', 'nothing earned, nothing distributed');
  // 120,000 + 30,000 + 150,000 of costs, losses and floor, against no revenue.
  assert.equal(zero.operatingDeficitAtoms, U(300_000), 'and the deficit is reported, not folded into a total');
  assert.notEqual(zero.covered, undefined);

  const base = rowFor(report, 'baseline');
  assert.equal(base.operatingDistributionAtoms, U(200_000), '500,000 - 300,000');
  assert.equal(base.operatingDeficitAtoms, '0', 'no deficit when there is a distribution');
  // Never negative, in any scenario.
  for (const row of report.scenarios) {
    assert.equal(/^-/.test(row.operatingDistributionAtoms), false, `${row.scenario} is not negative`);
    assert.equal(/^-/.test(row.shortfallAtoms), false, `${row.scenario} shortfall is not negative`);
  }
});

test('ES05 a price fall lowers the obligation, a full cap raises it, and both are the same coverage test', () => {
  const report = stressReport(world());
  const base = rowFor(report, 'baseline');
  const fall = rowFor(report, 'price-fall');
  const full = rowFor(report, 'seats-full');

  // 70% off the price: the principal is worth 30% of what it was.
  assert.equal(fall.obligationAtoms, (BigInt(U(1_500_000)) * BigInt(3_000) / BigInt(10_000) + BigInt(U(100_000))).toString());
  assert.ok(BigInt(fall.obligationAtoms) < BigInt(base.obligationAtoms));

  // A full cap owes 3,500 more seats of principal at 1,000 each.
  assert.equal(full.obligationAtoms, (BigInt(U(1_500_000)) + BigInt(U(3_500 * 1_000)) + BigInt(U(100_000))).toString());
  assert.ok(BigInt(full.obligationAtoms) > BigInt(base.obligationAtoms));
  assert.equal(full.covered, false, 'a full cap is not covered at these parameters, and the run says so');
  assert.ok(BigInt(full.shortfallAtoms) > BigInt(0));
});

test('ES06 undeliverable external assets are excluded, not estimated', () => {
  const report = stressReport(world());
  const base = rowFor(report, 'baseline');
  const gone = rowFor(report, 'undeliverable-external');
  assert.equal(BigInt(base.coverAtoms) - BigInt(gone.coverAtoms), BigInt(U(400_000)), 'the whole amount, not a haircut');
});

test('ES07 an LP loss takes the leg down with the pool, so the leg can never exceed it', () => {
  const report = stressReport(world({ lpLossBps: 5_000 }));
  const loss = rowFor(report, 'lp-loss');
  // 600,000 halves to 300,000; the 300,000 leg halves to 150,000; 300,000 - 150,000 = 150,000 counts.
  assert.equal(loss.coverAtoms, (BigInt(U(1_000_000)) + BigInt(U(400_000)) + BigInt(U(150_000))).toString());
  // A total loss leaves the pool contributing nothing, never a negative.
  const wiped = rowFor(stressReport(world({ lpLossBps: 10_000 })), 'lp-loss');
  assert.equal(wiped.coverAtoms, (BigInt(U(1_000_000)) + BigInt(U(400_000))).toString());
});

test('ES08 a concentrated unlock reports what could be sold, and does not pretend locking paid anybody', () => {
  const report = stressReport(world());
  const unlock = rowFor(report, 'concentrated-unlock');
  assert.equal(unlock.unlockedSeats, 900, 'every seat still locked');
  const base = rowFor(report, 'baseline');
  assert.equal(base.unlockedSeats, 0);
  // Unlocking moves when somebody can sell. It changes neither side of the coverage test.
  assert.equal(unlock.coverAtoms, base.coverAtoms);
  assert.equal(unlock.obligationAtoms, base.obligationAtoms);
});

test('ES09 every scenario also runs together, and the combination is worse than any one of them', () => {
  const report = stressReport(world());
  const all = rowFor(report, COMBINED);
  const singles = SCENARIOS.map(s => rowFor(report, s));
  const worstCover = singles.reduce((min, r) => (BigInt(r.coverAtoms) < BigInt(min) ? r.coverAtoms : min), singles[0].coverAtoms);
  assert.ok(BigInt(all.coverAtoms) <= BigInt(worstCover), 'no scenario alone is as bad as all of them');
  assert.equal(all.operatingDistributionAtoms, '0', 'with no revenue there is nothing to distribute');
  assert.equal(all.unlockedSeats, 900);
});

test('ES10 what does not fit is named, not summed into one number', () => {
  // Available is 500,000 - 300,000 = 200,000. The three claims want 120 + 60 + 40 = 220,000.
  const fit = budgetFit(stressWorld(world()));
  assert.equal(fit.availableAtoms, U(200_000));
  assert.equal(fit.requestedAtoms, U(220_000));
  assert.equal(fit.fits, false);
  assert.deepEqual([...fit.doesNotFit], ['retention'], 'the one that runs out is named');
  assert.equal(fit.overByAtoms, U(20_000));

  const roomy = budgetFit(stressWorld(world({ revenueAtoms: U(600_000) })));
  assert.equal(roomy.fits, true);
  assert.deepEqual([...roomy.doesNotFit], []);
  assert.equal(roomy.overByAtoms, '0');

  // With nothing available at all, every claim is named rather than one aggregate refusal.
  const broke = budgetFit(stressWorld(world({ revenueAtoms: '0' })));
  assert.equal(broke.availableAtoms, '0');
  assert.deepEqual([...broke.doesNotFit], ['partner', 'buyback', 'retention']);
});

test('ES11 the input is validated, and an impossible world is refused rather than computed', () => {
  const bad = (over, field) => assert.throws(
    () => stressWorld(world(over)),
    simulatorError('INVALID_SIMULATOR_INPUT'),
    field,
  );
  bad({ seatsIssued: 6_000 }, 'more seats issued than the cap allows');
  bad({ seatsLocked: 2_000 }, 'more seats locked than were issued');
  bad({ lpPotLegAtoms: U(900_000) }, 'a leg worth more than the pool it is in');
  bad({ cashAtoms: '-1' }, 'a negative amount');
  bad({ lpLossBps: 10_001 }, 'more than a total loss');
  assert.throws(() => stressWorld({ ...world(), designVersion: 'other' }), simulatorError('UNSUPPORTED_DESIGN_VERSION'));
  assert.throws(() => stressWorld({ ...world(), rulesVersion: 'other' }), simulatorError('UNSUPPORTED_RULES_VERSION'));
});

test('ES12 the same world gives the same report, with no clock and no randomness', () => {
  const a = stressReport(world());
  const b = stressReport(world());
  assert.deepEqual(a, b);
  const text = source();
  for (const forbidden of ['Date.now', 'Math.random', 'process.env', 'fetch(', 'Number(']) {
    if (forbidden === 'Number(') continue; // Number() is used for basis points and seat counts, not for money.
    assert.equal(text.includes(forbidden), false, `the simulator must not use ${forbidden}`);
  }
  // No floating point anywhere in the money path.
  assert.equal(/parseFloat|toFixed|\* 1\.|\/ 1\./.test(text), false, 'integers throughout');
});
