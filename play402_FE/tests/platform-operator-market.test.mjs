import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accumulateVolume, decideBuyback, decidePoke, decideQuote, decideVolumeReport, emptyVolume, volumeEvidence,
} from '../src/adapters/platform-operator/market.ts';
import { checkOperatorFile } from '../src/adapters/platform-operator/config.ts';

// The operator's market jobs (stage 3 and 5): the decisions, over plain values.
const E18 = 10n ** 18n;
const tx = n => `0x${n.toString(16).padStart(64, '0')}`;
const POOL = '0x00000000000000000000000000000000000000aa';
const EXECUTOR = '0x00000000000000000000000000000000000000e8';

test('OM01 the oracle is poked when a checkpoint is due, and never before the pool exists', () => {
  assert.equal(decidePoke({ poolExists: false, checkpoints: 0, lastCheckpointAt: null, spacing: 3600, now: 100 }).kind, 'none');
  assert.equal(decidePoke({ poolExists: true, checkpoints: 0, lastCheckpointAt: null, spacing: 3600, now: 100 }).kind, 'poke');
  const early = decidePoke({ poolExists: true, checkpoints: 3, lastCheckpointAt: 1000, spacing: 3600, now: 4599 });
  assert.equal(early.kind, 'none');
  assert.match(early.reason, /due in 1s/);
  assert.equal(decidePoke({ poolExists: true, checkpoints: 3, lastCheckpointAt: 1000, spacing: 3600, now: 4600 }).kind, 'poke');
});

test('OM02 the quote that runs out first is refreshed first, and only for an open program', () => {
  const base = { exists: true, closed: false, opensAt: 0, closesAt: 10_000 };
  const programs = [
    { ...base, programId: 1, quoteExpiresAt: 5_000 },
    { ...base, programId: 2, quoteExpiresAt: 1_200 },
    { ...base, programId: 3, quoteExpiresAt: 900, closed: true },
    { ...base, programId: 4, quoteExpiresAt: 0, opensAt: 1_500 },
  ];
  const first = decideQuote(programs, 1_000, 600, 0);
  assert.deepEqual([first.kind, first.programId], ['refresh', 2], 'the closed program is ignored even though it expires first');
  // Program 4 opens in 500s: with a lead of 600s its first quote is published before it opens.
  const lead = decideQuote(programs.filter(p => p.programId === 4), 1_000, 600, 600);
  assert.deepEqual([lead.kind, lead.programId], ['refresh', 4]);
  assert.match(lead.reason, /no current quote/);
  assert.equal(decideQuote(programs.filter(p => p.programId === 4), 1_000, 600, 0).kind, 'none', 'without the lead it is not open yet');
  const current = decideQuote([{ ...base, programId: 1, quoteExpiresAt: 5_000 }], 1_000, 600, 0);
  assert.equal(current.kind, 'none');
  assert.match(current.reason, /runs out in 4000s/);
  assert.equal(decideQuote([], 1_000, 600, 0).kind, 'none');
});

test('OM03 volume only grows, leaves the protocol\'s own buying out, and names every swap it counted', () => {
  const start = emptyVolume(7, POOL, 100);
  assert.equal(start.scannedTo, 99);
  const swaps = [
    { blockNumber: 101, txHash: tx(1), logIndex: 0, wethAmount: 2n * E18, recipient: '0x0000000000000000000000000000000000000001', sender: POOL },
    { blockNumber: 105, txHash: tx(2), logIndex: 3, wethAmount: 5n * E18, recipient: EXECUTOR, sender: POOL },
    { blockNumber: 150, txHash: tx(3), logIndex: 1, wethAmount: E18, recipient: '0x0000000000000000000000000000000000000002', sender: POOL },
  ];
  const one = accumulateVolume(start, swaps, 150, 2_730_000_000n, [EXECUTOR]);
  assert.equal(one.swaps, 2);
  assert.equal(one.excluded, 1, "the executor's own buy is left out");
  assert.equal(one.wethVolume, (3n * E18).toString());
  assert.equal(one.unitVolume, (3n * 2_730_000_000n).toString());
  // The next range is valued at the next step's price, and added; what was counted is never revalued.
  const two = accumulateVolume(one, [{ blockNumber: 151, txHash: tx(4), logIndex: 0, wethAmount: E18, recipient: '0x0000000000000000000000000000000000000003', sender: POOL }], 160, 1_000_000_000n, [EXECUTOR]);
  assert.equal(two.unitVolume, (3n * 2_730_000_000n + 1_000_000_000n).toString());
  assert.notEqual(two.digest, one.digest);
  assert.notEqual(volumeEvidence(two), volumeEvidence(one));
  assert.equal(volumeEvidence(two), volumeEvidence({ ...two }), 'the evidence is a function of the state');
  assert.throws(() => accumulateVolume(two, [], 159, 1n, []), /backwards/);
  assert.throws(() => accumulateVolume(two, [{ ...swaps[0], blockNumber: 160 }], 170, 1n, []), /outside the range/);
  // Order of arrival does not change the digest.
  const shuffled = accumulateVolume(start, [...swaps].reverse(), 150, 2_730_000_000n, [EXECUTOR]);
  assert.equal(shuffled.digest, one.digest);
});

test('OM04 a report goes out when something new has traded, no more often than the interval', () => {
  const state = { ...emptyVolume(7, POOL, 100), unitVolume: '500', reported: '0', reportedAt: null };
  assert.equal(decideVolumeReport(state, 1_000, 3_600).kind, 'report');
  const reported = { ...state, reported: '500', reportedAt: 1_000 };
  assert.equal(decideVolumeReport(reported, 2_000, 3_600).kind, 'none', 'nothing new');
  const more = { ...reported, unitVolume: '800' };
  assert.match(decideVolumeReport(more, 2_000, 3_600).reason, /due in 2600s/);
  assert.equal(decideVolumeReport(more, 4_600, 3_600).kind, 'report');
});

test('OM05 a buy is sized to the tightest of its limits, and says which one bound it', () => {
  const read = {
    now: 10_000, periodId: 3, periodOpen: true, paused: false,
    remainingBuyback: 50_000n * 10n ** 6n, remainingPartner: 1_000n * 10n ** 6n,
    maxBatch: 10_000n * 10n ** 6n, maxParticipationBps: 1000, spentOnVenue: 0n, cash: 100_000n * 10n ** 6n,
    monthRoom: 10n ** 9n * E18, observation: { referencePrice: 27_306n, periodVolume: 200_000n * 10n ** 6n }, lastBuyAt: {},
  };
  const rule = { destination: 'Burn', maxSpendAtoms: (20_000n * 10n ** 6n).toString(), minIntervalSeconds: 3_600, slippageBps: 100 };
  const buy = decideBuyback(read, [rule]);
  assert.equal(buy.kind, 'buy');
  assert.equal(buy.spend, 10_000n * 10n ** 6n);
  assert.match(buy.reason, /bound by the batch cap/);
  assert.equal(buy.minPotOut, ((10_000n * 10n ** 6n * E18) / 27_306n) * 9_900n / 10_000n);
  // Participation: 10% of 50,000 of volume, 3,000 already spent here.
  const thin = decideBuyback({ ...read, observation: { referencePrice: 27_306n, periodVolume: 50_000n * 10n ** 6n }, spentOnVenue: 3_000n * 10n ** 6n }, [rule]);
  assert.equal(thin.spend, 2_000n * 10n ** 6n);
  assert.match(thin.reason, /participation headroom/);
  // A partner delivery draws the partner purse, never the buyback one.
  const partner = decideBuyback(read, [{ ...rule, destination: 'PartnerDelivery' }]);
  assert.equal(partner.spend, 1_000n * 10n ** 6n);
  assert.match(partner.reason, /period purse/);
  // The interval, per rule; the next rule still gets its turn.
  const waited = decideBuyback({ ...read, lastBuyAt: { 0: 9_000 } }, [rule, { ...rule, destination: 'RewardRestock' }]);
  assert.deepEqual([waited.kind, waited.rule, waited.destination], ['buy', 1, 'RewardRestock']);
  // Refusals that stop everything, each named.
  assert.match(decideBuyback({ ...read, paused: true }, [rule]).reason, /paused/);
  assert.match(decideBuyback({ ...read, periodOpen: false }, [rule]).reason, /not open/);
  assert.match(decideBuyback({ ...read, observation: { refused: 'SpotDeviates(1, 2, 200)' } }, [rule]).reason, /will not observe: SpotDeviates/);
  assert.match(decideBuyback({ ...read, cash: 0n }, [rule]).reason, /executor’s cash is exhausted/);
  assert.equal(decideBuyback(read, []).kind, 'none');
});

test('OM07 a partner delivery fits the month\'s reward room even at a fill the slippage allows, and a full month does not hold the other rules back', () => {
  const read = {
    now: 10_000, periodId: 3, periodOpen: true, paused: false,
    remainingBuyback: 50_000n * 10n ** 6n, remainingPartner: 50_000n * 10n ** 6n,
    maxBatch: 10_000n * 10n ** 6n, maxParticipationBps: 1000, spentOnVenue: 0n, cash: 100_000n * 10n ** 6n,
    monthRoom: 100_000n * E18, observation: { referencePrice: 27_306n, periodVolume: 200_000n * 10n ** 6n }, lastBuyAt: {},
  };
  const partner = { destination: 'PartnerDelivery', maxSpendAtoms: (20_000n * 10n ** 6n).toString(), minIntervalSeconds: 3_600, slippageBps: 100 };
  // 100,000 POT at 0.027306 less 1%: 2,703.294 of the settlement asset.
  const sized = decideBuyback(read, [partner]);
  assert.equal(sized.spend, (100_000n * E18 * 27_306n * 9_900n) / (E18 * 10_000n));
  assert.match(sized.reason, /bound by the month’s reward room/);
  // Even a fill 1% better than the reference, which the executor accepts, stays inside the room.
  assert.ok((sized.spend * E18 * 10_000n) / (27_306n * 9_900n) <= read.monthRoom);
  // The room binds only a partner delivery: a burn is not a reward commitment.
  const burn = decideBuyback(read, [{ ...partner, destination: 'Burn' }]);
  assert.match(burn.reason, /bound by the batch cap/);
  // A full month skips the partner rule by name and the next rule buys.
  const full = decideBuyback({ ...read, monthRoom: 0n }, [partner, { ...partner, destination: 'RewardRestock' }]);
  assert.deepEqual([full.kind, full.rule, full.destination], ['buy', 1, 'RewardRestock']);
  const alone = decideBuyback({ ...read, monthRoom: 0n }, [partner]);
  assert.equal(alone.kind, 'none');
  assert.match(alone.reason, /rule 0: the month’s reward room is exhausted/);
});

test('OM06 the market jobs refuse a file that is missing their keys, or gives both keys to one person', () => {
  const base = {
    rpcUrl: 'http://127.0.0.1:8545', manifest: 'manifest.json', artifacts: 'out', stateDir: 'state', intervalSeconds: 5, alertAfter: 3,
    keys: { operator: 'OPERATOR_KEY', publisher: 'PUBLISHER_KEY', playPrice: 'PLAY_PRICE_KEY' },
    jobs: {
      dailypot: { enabled: false, lookBack: 3, protocolId: 1 },
      beacon: { enabled: false, relays: [], relayTimeoutMs: 1000, lookBack: 3 },
      play: { enabled: false, batch: 50, price: { kind: 'none' } },
      epochRewards: { enabled: false, logChunk: 5000, market: { kind: 'none' }, nav: { kind: 'none' }, policy: {}, publish: { kind: 'file', path: 'x' } },
      indexer: { enabled: false, url: 'http://x', secretEnv: 'X' },
    },
    alerts: { webhookEnv: null },
  };
  assert.doesNotThrow(() => checkOperatorFile(base), 'the new jobs are off when absent');
  const volume = { enabled: true, logChunk: 5000, maxBlocksPerStep: 100000, minReportIntervalSeconds: 3600 };
  const buyback = { enabled: true, rules: [{ destination: 'Burn', maxSpendAtoms: '1000000', minIntervalSeconds: 3600, slippageBps: 100 }] };
  assert.throws(() => checkOperatorFile({ ...base, jobs: { ...base.jobs, volume } }), /keys\.volumeReporter/);
  assert.throws(() => checkOperatorFile({ ...base, jobs: { ...base.jobs, buyback } }), /keys\.buybackExecutor/);
  const both = { ...base, keys: { ...base.keys, volumeReporter: 'SAME_KEY', buybackExecutor: 'SAME_KEY' }, jobs: { ...base.jobs, volume, buyback } };
  assert.throws(() => checkOperatorFile(both), /must be different keys/);
  const fine = { ...both, keys: { ...both.keys, buybackExecutor: 'BUYBACK_KEY' } };
  assert.doesNotThrow(() => checkOperatorFile(fine));
  assert.throws(() => checkOperatorFile({ ...fine, jobs: { ...fine.jobs, buyback: { enabled: true, rules: [{ ...buyback.rules[0], destination: 'Moon' }] } } }), /destination must be one of/);
  assert.throws(() => checkOperatorFile({ ...fine, jobs: { ...fine.jobs, buyback: { enabled: true, rules: [] } } }), /at least one rule/);
  assert.throws(() => checkOperatorFile({ ...base, jobs: { ...base.jobs, bondQuotes: { enabled: true, refreshBeforeSeconds: 0, leadSeconds: 0 } } }), /refreshBeforeSeconds/);
});
