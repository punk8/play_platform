import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { demoLedgerInput, simulationEnabled, stagePreviewEnabled } from '../src/lib/platform/demo.ts';
import { buildLedger } from '../src/lib/platform/read-model.ts';
import { SIMULATED_SALE, SIMULATED_TREASURY, simulatedDistributionPreviews, simulatedFoundingView, simulatedHouseView, simulatedSupportView, simulatedTreasuryPreview } from '../src/lib/platform/simulated.ts';
import { distributionsView, overviewView, treasuryView } from '../src/lib/platform/view.ts';

const symbols = { play: 'PLAY', pot: 'POT' };

test('DM01 the bundled rehearsal ledger builds a complete ledger, flagged simulated, when no chain is configured', () => {
  delete process.env.NEXT_PUBLIC_PLATFORM_DEMO;
  assert.equal(simulationEnabled(), true);
  const input = demoLedgerInput();
  assert.ok(input, 'fixture available');
  assert.equal(input.config.chainId, 31337, 'the local Anvil chain, never a public one');
  assert.equal(input.events.length, 66);
  assert.equal(input.leaves.length, 22);
  const ledger = Object.freeze({ ...buildLedger(input), simulated: true });
  assert.equal(ledger.configured, true);
  assert.equal(ledger.epochs.length, 3);
  assert.equal(ledger.roots.length, 6);
  assert.equal(ledger.treasury.supply.totalSupplyAtoms, (8_000_000n * 10n ** 18n).toString(), 'the decided plan A genesis, not the rejected plan B');
  assert.equal(ledger.treasury.supply.maxSupplyEffectiveAtoms, (10_000_000n * 10n ** 18n).toString());
  assert.deepEqual(ledger.treasury.buckets.map(b => b.budgetAtoms), [1_500_000n, 500_000n, 300_000n, 200_000n].map(v => (v * 10n ** 18n).toString()));
  assert.equal(ledger.treasury.monthly.capAtoms, (160_000n * 10n ** 18n).toString(), 'two percent of the 8,000,000 month-start supply');
  for (const view of [overviewView(ledger, symbols), treasuryView(ledger, symbols), distributionsView(ledger, symbols)]) {
    assert.equal(view.state, 'ready');
    assert.equal(view.simulated, true, 'every view carries the simulated flag');
  }
  const real = buildLedger(input);
  assert.equal(overviewView(real, symbols).simulated, false, 'a configured chain is never marked simulated');
  const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../src/lib/platform/demo-ledger.json', import.meta.url)), 'utf8'));
  assert.match(raw.label, /Not a live chain/);
});

test('DM02 NEXT_PUBLIC_PLATFORM_DEMO=off removes the simulated ledger and the previews', () => {
  process.env.NEXT_PUBLIC_PLATFORM_DEMO = 'off';
  process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW = 'on';
  assert.equal(simulationEnabled(), false);
  assert.equal(demoLedgerInput(), null);
  assert.equal(stagePreviewEnabled(), false, 'no stage preview without the simulation');
  delete process.env.NEXT_PUBLIC_PLATFORM_DEMO;
  delete process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW;
});

test('DM04 the stage previews are opt-in: by default the founding sale is not open and nothing is reserved', () => {
  delete process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW;
  assert.equal(stagePreviewEnabled(), false);
  const launched = simulatedFoundingView('POT', false);
  assert.equal(launched.inFlight, false);
  assert.equal(launched.reserved, 0);
  assert.equal(launched.status, 'STAGE 2 · NOT OPEN');
  assert.equal(launched.stats[2].value, '0 / 1,500');
  assert.ok(launched.useOfFunds.every(row => row.amount === '—'), 'no amounts before a raise');
  assert.deepEqual(launched.terms.map(row => row.state), ['Draft', 'Draft', 'Draft', 'Draft', 'Draft', 'Decided', 'Draft', 'Draft', 'Frozen'], 'only the pool price is frozen; the seats, the price, the lock, the quotas, the eligibility and the refund are draft');
  assert.deepEqual(launched.terms.map(row => row.term), ['Genesis seats', 'Lock period', 'Exit cooldown', 'Seat cap and later quota', 'Per-entity limit and eligibility', 'Activation', 'Refund', 'Effective sale price', 'Initial pool price'], 'V0.4 p37: cost, POT per seat, K / L / cooldown, quotas, use of funds, refund and activation');
  assert.doesNotMatch(JSON.stringify(launched), /D-K\d/, 'no internal decision ids on the page');
  process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW = 'on';
  assert.equal(stagePreviewEnabled(), true);
  delete process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW;
});

test('DM03 the stage previews are internally consistent and carry no on-page simulation label', () => {
  assert.equal(SIMULATED_SALE.genesisSeats * SIMULATED_SALE.potPerSeat, 1_500_000, 'the frozen plan-A sale principal backs the seats');
  assert.equal(SIMULATED_SALE.useOfFunds.reduce((sum, row) => sum + row.bps, 0), 10_000, 'use of funds adds to 100%');
  assert.ok(SIMULATED_SALE.seatsReserved <= SIMULATED_SALE.genesisSeats);
  assert.ok(SIMULATED_TREASURY.lockedSeats + SIMULATED_TREASURY.unsoldSeats === SIMULATED_SALE.genesisSeats, 'locked plus unsold equals the genesis seats');
  const founding = simulatedFoundingView('POT');
  assert.equal(founding.status, 'STAGE 2 · SALE OPEN · TERMS NOT FROZEN');
  assert.equal(founding.stats[1].value, '1,500');
  assert.equal(founding.useOfFunds.map(row => row.amount).join(' | '), '116.82 ETH | 120.36 ETH | 81.42 ETH | 35.40 ETH');
  const house = simulatedHouseView('POT', 'U');
  assert.equal(house.status, 'STAGE 2 · FOUNDING HOUSE');
  assert.equal(house.stats[1].value, '5,000 POT');
  assert.equal(house.stats[3].value, 'Epoch 8', 'floor((1*30 + 180 + 30) / 30) = 8, the maturity cliff K0-2 flagged');
  const support = simulatedSupportView('U');
  assert.equal(support.status, 'STAGE 3 · GROWTH ROUND 1');
  assert.equal(support.stats[1].value, '20,000.00 U');
  const treasury = simulatedTreasuryPreview('POT');
  assert.equal(treasury.unlocks[0].pot, '1,180,000 POT');
  assert.equal(treasury.unlocks[0].share, '236.00% of the pool POT');
  const previews = simulatedDistributionPreviews('POT', 'U');
  assert.equal(previews.partner.rows.length, 2);
  assert.match(previews.launch.note, /^Seat launch subsidies/);
  for (const text of [founding.status, house.status, support.status, previews.partner.note, previews.launch.note]) assert.doesNotMatch(text, /simulated|illustrative|example/i, 'the pages read like the launched product');
  assert.doesNotMatch(JSON.stringify([founding, house, support, treasury, previews]), /\p{Script=Han}/u);
});
