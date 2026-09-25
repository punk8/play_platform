import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkParams } from './platform-rehearsal/deploy/params.ts';
import { buildProposal, PROPOSAL_ACTIONS } from './platform-rehearsal/deploy/proposals.ts';
import { checkOperatorFile } from '../src/adapters/platform-operator/config.ts';

// The main-network proposal (MAINNET-PARAMS-PROPOSAL.md) is three files a program can check. A proposal nobody
// runs through the checks drifts into values the deployment would refuse, or quietly fills in what only people
// can decide.
const read = name => JSON.parse(readFileSync(fileURLToPath(new URL(`../verification/${name}`, import.meta.url)), 'utf8'));
const proposal = read('platform-params.mainnet.proposal.json');
const template = read('platform-params.mainnet.template.json');
const decisions = read('platform-decisions.mainnet.proposal.json').decisions;
const operator = read('operator.mainnet.proposal.json');

// Section 13 of the proposal: an address, a key, a document hash, a date, or the PLAY table.
const NEEDS_PEOPLE = [
  'governance.safe', 'governance.guardian', 'governance.cashAllocator',
  'operators.publisher', 'operators.buybackExecutor', 'operators.volumeReporter', 'operators.strategist',
  'calendar.t0', 'dailypot.t0', 'dailypot.community', 'dailypot.channel',
  'dailypot.registration.agreementHash', 'dailypot.registration.revenueScopeHash', 'dailypot.registration.termEnd',
  'play.lines', 'pot.teamBeneficiary', 'pot.ecosystemBeneficiary', 'houses.rightsManifestHash',
].sort();

const keysOf = (node, at = '') => (node && typeof node === 'object' && !Array.isArray(node) && at !== 'pot.genesisTable'
  ? Object.entries(node).flatMap(([key, value]) => [`${at}${key}`, ...keysOf(value, `${at}${key}.`)])
  : []);
const get = (root, path) => path.split('.').reduce((node, key) => node?.[key], root);

test('MP01 the parameter proposal leaves open exactly what only people can supply, and every other value passes the deployment check', () => {
  const checked = checkParams(proposal);
  assert.deepEqual(checked.missing.map(m => m.path).sort(), NEEDS_PEOPLE, 'the pending values are the people-only ones, no more and no fewer');
  for (const error of checked.errors) assert.match(error, /is not decided/, `a proposed value the check refuses: ${error}`);
  assert.equal(checked.errors.length, NEEDS_PEOPLE.length);
});

test('MP02 the proposal keeps the template\'s shape, its chain facts and every frozen value', () => {
  assert.deepEqual(keysOf(proposal).sort(), keysOf(template).sort(), 'same keys as the template');
  for (const path of ['network.chainId', 'assets.weth', 'assets.positionManager', 'venues.factory', 'venues.router', 'venues.ethUsdFeed', 'venues.sequencerFeed', 'venues.sequencerGraceSeconds']) {
    assert.deepEqual(get(proposal, path), get(template, path), `chain fact ${path}`);
  }
  assert.deepEqual(proposal.pot.genesisTable, template.pot.genesisTable, 'D-K2 plan A, frozen 2026-09-18');
  assert.equal(proposal.dailypot.marginRounds, 40, 'frozen 2026-09-22 (DAILYPOT-PARAMS §1)');
  assert.equal(template.dailypot.marginRounds, 40, 'and the template says so too');
  assert.equal(proposal.dailypot.registration.contributionRateBps, 1500, 'D-K3a, frozen 2026-09-17');
  // The Seat constants must cover the frozen sale line exactly: 1,500 seats of K.
  const K = BigInt(proposal.seats.potPerSeat);
  const saleLine = BigInt(proposal.pot.genesisTable.lines.find(line => line.id === 'sale-principal').amount) * 10n ** 18n;
  assert.equal(K * BigInt(proposal.pot.genesisTable.seat.genesisSeats), saleLine);
  assert.equal(proposal.seats.seatCap, proposal.pot.genesisTable.seat.seatCap);
});

// Placeholders for what people supply or the day computes, so every *proposed* value is still checked by the tool.
const A = n => `0x${n.toString(16).padStart(40, '0')}`;
const B32 = n => `0x${n.toString(16).padStart(64, '0')}`;
const T = 2_000_000_000;
const FILL = {
  'freeze-sale-terms': input => ({ ...input, saleStart: T, saleEnd: T + 14 * 86_400, settleBy: T + 21 * 86_400, activationTime: T + 30 * 86_400, eligibilityRoot: B32(1), termsHash: B32(2), uses: input.uses.map((use, i) => ({ ...use, to: A(0x100 + i) })) }),
  'freeze-pool-terms': input => ({
    ...input, token0: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', token1: A(2n ** 160n - 1n),
    amount0: '148500000000000000000', amount1: '495000000000000000000000', amount0Min: '144045000000000000000', amount1Min: '480150000000000000000000',
    sqrtPriceX96: '4574240095500993129133247561728', sqrtPriceMinX96: '4528497694545983197841915086110', sqrtPriceMaxX96: '4619982496456003060424580037345', termsHash: B32(3),
  }),
  'set-period-policy': input => ({ ...input, buybackBudget: '1', partnerBudget: '1' }),
  // The PLAY pool is a decision: priced in the settlement asset here, with no conversion feed.
  'set-play-price-source': input => ({ ...input, quote: proposal.assets.unit.address, fee: 10000, minDepth: '1', quoteUsdFeed: 'none', unitUsdFeed: 'none', maxFeedAgeSeconds: 0 }),
  'initialise-guard': input => ({ ...input, guard: '1' }),
  'open-bond-program': input => ({ ...input, opensAt: T, closesAt: T + 30 * 86_400 }),
  'set-strategy-limits': input => ({ ...input, cashFloorAbsolute: '1' }),
};
const MANIFEST = {
  ...Object.fromEntries(['rootManager', 'partnerManager', 'buyback', 'issuance', 'playSeason', 'sale', 'polManager', 'capitalPolicy', 'bonds', 'strategy', 'controller', 'seatPower', 'seats', 'registry', 'saleLineEscrow', 'polLineEscrow', 'saleReserve', 'marketVault', 'playPriceAdapter']
    .map((key, i) => [key, A(0xa00 + i)])),
  // POT sorts above WETH, as it almost surely will on 4663 (MAINNET-PARAMS-PROPOSAL.md section 5).
  pot: A(2n ** 160n - 1n), weth: proposal.assets.weth,
};
const nulls = (node, at = '') => (node === null ? [at] : typeof node === 'object'
  ? Object.entries(node).flatMap(([key, value]) => nulls(value, at ? `${at}.${key}` : key)) : []);

test('MP03 every proposed governance decision builds through the tool the Safe\'s files come from', () => {
  for (const decision of decisions) {
    assert.ok(PROPOSAL_ACTIONS.includes(decision.action), `unknown action ${decision.action}`);
    const open = nulls(decision.input);
    const fill = FILL[decision.action];
    if (open.length > 0) assert.ok(fill, `${decision.action} leaves ${open.join(', ')} open without saying who supplies them`);
    const input = fill ? fill(decision.input) : decision.input;
    assert.deepEqual(nulls(input), [], `${decision.action}: every open input has a placeholder`);
    assert.doesNotThrow(() => buildProposal(decision.action, MANIFEST, input, { potPoolFee: proposal.venues.potPoolFee }), decision.action);
  }
  // The season is v1.3's genesis budget, and its reserve is exactly the ninety round caps.
  const season = decisions.find(d => d.action === 'open-play-season').input;
  assert.equal(season.budgetAtoms, (578_880n * 10n ** 18n).toString());
  const budget = BigInt(season.budgetAtoms);
  const d0 = (budget * 32n) / 945n;
  let caps = 0n;
  for (let round = 1; round <= 90; round++) caps += d0 >> BigInt(Math.floor((round - 1) / 15));
  assert.equal(season.reservedAtoms, caps.toString());
  // The reward schedule and the operator's tranche split describe the same vesting.
  const schedule = decisions.find(d => d.action === 'register-reward-schedule').input.delays;
  assert.equal(schedule.length, operator.jobs.epochRewards.policy.tranchesBps.length);
  // The pool fee in the terms is the pool the oracle reads.
  assert.equal(decisions.find(d => d.action === 'freeze-pool-terms').input.fee, proposal.venues.potPoolFee);
});

test('MP04 the operator proposal passes the operator\'s own file check and prices PLAY the way v1.3 allows', () => {
  assert.doesNotThrow(() => checkOperatorFile(operator));
  const names = Object.values(operator.keys);
  assert.equal(new Set(names).size, names.length, 'every key its own name');
  assert.equal(operator.keys.playPrice, undefined, 'v1.3 p8: no key prices a round on the main network');
  assert.deepEqual(operator.jobs.play.price, { kind: 'adapter' }, 'v1.3 p8: the market prices each round; until the Timelock sets the source, rounds wait');
  assert.ok(!operator.jobs.nav.holders.includes('partnerReserve'), 'V0.4 p24: assets reserved for a distribution are not support');
  assert.equal(operator.jobs.epochRewards.policy.launchApp.deadlineEpoch, 6, 'D-K2e: n = 6');
  assert.equal(operator.jobs.epochRewards.policy.units.stablecoinUnit, proposal.play.stablecoinUnit, 'one settlement unit everywhere');
  assert.equal(operator.jobs.buyback.rules[0].slippageBps, decisions.find(d => d.action === 'set-buyback-limits').input.maxSlippageBps);
});
