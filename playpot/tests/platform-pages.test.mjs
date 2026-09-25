import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, indexStep } from '../src/lib/platform/indexer.ts';
import { buildLedger } from '../src/lib/platform/read-model.ts';
import { DISCLOSURES, PLATFORM_NAV, POL_SOURCE_LABEL, PLAY_SOURCE_LABEL, STALE_AFTER_SECONDS, disclosuresFor, distributionsView, ledgerChip, overviewView, treasuryView } from '../src/lib/platform/view.ts';
import { ADDRESSES, CONFIG, LEAVES, baseLogs, memorySource, snapshotValuesAt } from './platform-fixtures.mjs';
import { withTreasuryLive } from '../src/lib/platform/treasury-live.ts';

const symbols = { play: 'PLAY', pot: 'POT' };

async function ledger() {
  const source = memorySource({ head: 25, logs: baseLogs(), snapshotValues: snapshotValuesAt });
  const store = createMemoryStore();
  for (let i = 0; i < 20; i++) {
    const outcome = await indexStep({ source, store, config: CONFIG });
    if (!outcome.ok || outcome.status === 'idle') break;
  }
  await store.putLeaves(LEAVES);
  return buildLedger({ config: CONFIG, cursor: await store.readCursor(), events: await store.listEvents(), snapshots: await store.listSnapshots(), leaves: await store.listLeaves() });
}

function english(value) {
  assert.doesNotMatch(JSON.stringify(value), /\p{Script=Han}/u);
}

test('PP01 the platform navigation and the fixed disclosures are the ones the plan prescribes', () => {
  assert.deepEqual(PLATFORM_NAV.map(item => item.label), ['Kingdom', 'Founding', 'My House', 'Distributions', 'Support', 'Treasury', 'Bond', 'Rollpot']);
  assert.deepEqual(PLATFORM_NAV.map(item => item.href), ['/kingdom', '/founding', '/house', '/distributions', '/support', '/treasury', '/bond', '/rollpot']);
  assert.deepEqual(DISCLOSURES, [
    'Owning a House is not equity in any company or dApp.',
    'Distributions can be zero in a period with no surplus.',
    'Principal comes back as the same number of POT, not as ETH.',
    'Launch subsidies are shown apart from operating distributions.',
  ]);
  assert.equal(POL_SOURCE_LABEL('POT'), 'POT incentives · from the Playpot platform, every epoch');
  assert.equal(disclosuresFor('PP')[2], 'Principal comes back as the same number of PP, not as ETH.', 'the symbol comes from configuration');
  assert.equal(PLAY_SOURCE_LABEL('PLAY'), 'PLAY rewards · from Rollpot, every round');
});

test('PP02 the overview shows the dApp directory with Rollpot first, real contributions, costs, capital allocation and outcomes', async () => {
  const view = overviewView(await ledger(), symbols);
  english(view);
  assert.equal(view.state, 'ready');
  assert.equal(view.status.epochId, 2);
  assert.match(view.status.label, /^EPOCH 2 · CLOSES /);
  assert.equal(view.dapps[0].name, 'Rollpot');
  assert.equal(view.dapps[0].kind, 'Self-operated');
  assert.equal(view.dapps[0].contributionRate, '15.00%');
  assert.equal(view.dapps[0].thisEpoch, '30.00 U');
  assert.equal(view.dapps[0].allTime, '54.00 U');
  assert.equal(view.dapps[0].polConfirmed, '150.00 POT');
  assert.deepEqual(view.contributions.map(row => [row.epoch, row.amount, row.events]), [['Epoch 1', '24.00 U', 2], ['Epoch 2', '30.00 U', 1]]);
  assert.equal(view.costs.rows.length, 0);
  assert.match(view.costs.note, /No approved operating cost budget/);
  assert.equal(view.capital.rows[0].epoch, 'Epoch 2');
  assert.equal(view.capital.rows[0].fAvailable, '30.00 U');
  assert.deepEqual(Object.keys(view.capital.rows[0]), ['epoch', 'fNew', 'fAvailable', 'retained', 'buyback', 'pol', 'growth', 'partner', 'unallocated']);
  assert.deepEqual(view.capital.total, { fAvailable: '54.00 U', unallocated: '54.00 U' });
  assert.equal(view.costs.total, '0.00 U');
  assert.doesNotMatch(view.capital.note, /D-K\d/);
  assert.match(view.capital.note, /policy .*not frozen/i);
  assert.deepEqual(view.outcomes, { rootsConfirmed: 1, polConfirmed: '150.00 POT', polClaimed: '63.00 POT', claims: 1 });
  assert.equal(view.rollpotSource, 'PLAY rewards · from Rollpot, every round');
  assert.equal(view.polSource, 'POT incentives · from the Playpot platform, every epoch');
  assert.equal(view.asOf, 'Block 20 · 2027-01-15 08:04 UTC');
});

test('PP03 the treasury page never omits a denominator, and stage-2/3 lines read as not open rather than as zero success', async () => {
  const view = treasuryView(await ledger(), symbols);
  english(view);
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.netAssets, [{ asset: 'U', recorded: '54.00 U', withdrawn: '4.00 U', balance: '50.00 U' }]);
  assert.equal(view.principal.value, '0 POT');
  assert.match(view.principal.note, /stage 2/i);
  assert.equal(view.unclaimedSale.value, '0 POT');
  assert.equal(view.payables, '87.00 POT');
  assert.deepEqual(view.buyback.map(row => row.value), ['0 POT', '0 POT', '0 POT', '0 POT'], 'four destinations, never merged (V0.4 p37)');
  assert.deepEqual(view.buyback.map(row => row.label), ['Burned for good', 'Restocked to the reward reserve', 'Paired into protocol-owned liquidity', 'Delivered to partner distributions']);
  assert.deepEqual(view.seats.counters.map(item => [item.label, item.value]), [['Active seats', '0'], ['Ever issued', '0'], ['Sold, unclaimed', '0'], ['Reserved, open', '0'], ['Remaining under the cap', '—'], ['Closed', '0']], 'the six seat counters are shown as zero, not omitted');
  assert.equal(view.seats.cap, 'Not frozen');
  assert.deepEqual(view.seats.share, { current: '—', atCap: '—' });
  assert.equal(view.principalWithdrawn, '0 POT');
  assert.equal(view.restricted, 'None');
  assert.match(view.reserve.runway, /^About [\d,]+ epochs of inventory/);
  assert.deepEqual(view.supply, { complete: '10,000,000 POT', total: '10,000,000 POT', committed: '0 POT', max: '12,000,000 POT' });
  assert.deepEqual({ balance: view.reserve.balance, released: view.reserve.released }, { balance: '1,999,850 POT', released: '150 POT' });
  assert.deepEqual(view.monthly, { month: 'Month 2', committed: '150 POT', cap: '200,000 POT', capPending: false, used: '0.07%' });
  assert.deepEqual(view.buckets.map(b => [b.name, b.budget, b.committed]), [['App', '1,000,000 POT', '150 POT'], ['Stake', '0 POT', '0 POT'], ['Launch', '0 POT', '0 POT'], ['LaunchApp', '200,000 POT', '0 POT']]);
  assert.equal(view.ledger.rows[1].epoch, 'Epoch 2');
  assert.deepEqual(Object.keys(view.ledger.rows[0]), ['epoch', 'contributions', 'realized', 'costs', 'unrecoveredLoss', 'reserveTopUp', 'approvedRetained', 'fNew', 'fAvailable', 'retained', 'buyback', 'pol', 'growth', 'partner', 'unallocated'], 'every budget of the split is a column');
  assert.match(view.unlocks.note, /No locked positions/);
  assert.deepEqual(view.disclosures, ['Distributions can be zero in a period with no surplus.', 'Principal comes back as the same number of POT, not as ETH.']);
});

test('PP04 the distributions view exposes three tabs with only PoL open at stage 1', async () => {
  const view = distributionsView(await ledger(), symbols);
  english(view);
  assert.deepEqual(view.tabs.map(tab => [tab.id, tab.label, tab.open]), [['partner', 'Partner distributions', false], ['launch', 'Launch subsidy', false], ['pol', 'PoL rewards', true]]);
  assert.match(view.tabs[0].note, /stage 3/i);
  assert.match(view.tabs[1].note, /stage 2/i);
  assert.equal(view.pol.source, 'POT incentives · from the Playpot platform, every epoch');
  assert.deepEqual(view.pol.roots.map(r => [r.rootId, r.status, r.total, r.funded]), [[1, 'Confirmed', '150.00 POT', '150.00 POT']]);
  assert.deepEqual(view.disclosures, ['Distributions can be zero in a period with no surplus.', 'Launch subsidies are shown apart from operating distributions.']);
  assert.equal(view.pol.chainId, 46630);
  assert.equal(view.pol.distributor, ADDRESSES.distributor);
});

test('PP05 empty, unconfigured and failed ledgers render explicit states without any success wording', async () => {
  const empty = overviewView(buildLedger({ config: CONFIG, cursor: null, events: [], snapshots: [], leaves: [] }), symbols);
  assert.equal(empty.state, 'empty');
  assert.match(empty.message, /No indexed blocks yet/);
  const unconfigured = treasuryView(buildLedger({ config: null, cursor: null, events: [], snapshots: [], leaves: [] }), symbols);
  assert.equal(unconfigured.state, 'unconfigured');
  assert.match(unconfigured.message, /not connected to a chain/i);
  const failed = distributionsView({ configured: true, error: 'ledger unavailable' }, symbols);
  assert.equal(failed.state, 'error');
  assert.equal(failed.message, 'The public ledger could not be read. Try again in a moment.');
  for (const view of [empty, unconfigured, failed]) assert.doesNotMatch(JSON.stringify(view), /success|claimed 0|confirmed 0/i);
});

test('PP03b with the seat contracts read live, the treasury shows their figures, not the stage-2 placeholders', async () => {
  const live = withTreasuryLive(await ledger(), {
    seats: { active: '3', everIssued: '3', unclaimed: '0', reservedOpen: '0', remaining: '4997', closed: '0', cap: '5000' },
    lockedPrincipalAtoms: (3000n * 10n ** 18n).toString(), unclaimedSaleAtoms: (1000n * 10n ** 18n).toString(), principalWithdrawnAtoms: '0',
    buyback: null, unlocks: { status: 'live', lockedSeats: '3', pendingSeats: '0', nextUnlock: 1_805_722_724 }, truncated: false,
  });
  const view = treasuryView(live, symbols);
  english(view);
  assert.equal(view.principal.value, '3,000 POT');
  assert.doesNotMatch(view.principal.note, /stage 2/i, 'the note does not say the stage has not opened');
  assert.equal(view.unclaimedSale.value, '1,000 POT');
  assert.doesNotMatch(view.unclaimedSale.note, /stage 2/i);
  assert.equal(view.maturing.value, '3');
  assert.match(view.maturing.note, /first batch unlocks \d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(view.unlocks.note, /No locked positions/);
  assert.doesNotMatch(view.principalWithdrawnNote, /before the sale settles/);
  assert.deepEqual(view.seats.counters.map(item => item.value), ['3', '3', '0', '0', '4,997', '0']);
});

test('PP03c the reward inventory runway averages over every closed epoch since T0, not only the ones with a release', async () => {
  const base = await ledger();
  const view = treasuryView(base, symbols);
  const later = treasuryView({ ...base, currentEpoch: 41, epochs: base.epochs.map(epoch => ({ ...epoch, status: 'closed' })) }, symbols);
  const epochs = text => Number(text.match(/^About ([\d,]+) epochs/)[1].replace(/,/g, ''));
  assert.ok(epochs(later.reserve.runway) > epochs(view.reserve.runway), `${later.reserve.runway} vs ${view.reserve.runway}`);
});

test('PP03d a ledger that stopped following the chain is not called live', async () => {
  const base = await ledger();
  const readAt = Number(base.cursor.blockTimestamp);
  const fresh = ledgerChip(base, readAt + 60);
  assert.equal(fresh.live, true);
  assert.match(fresh.text, /^Epoch \d+ · Live$/);
  const stale = ledgerChip(base, readAt + STALE_AFTER_SECONDS + 1);
  assert.equal(stale.live, false);
  assert.match(stale.text, /^Index behind · last block \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
});
