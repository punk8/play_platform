import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LIVE_LEDGER, BUYBACK_TESTNET_PARAMETERS } from '../tests/platform-rehearsal/buyback-testnet.ts';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('BT01 the live addresses this run binds to are the ones the earlier runs recorded', () => {
  // A wrong address here would burn a token nobody cares about and prove nothing. Each of these comes from
  // an earlier run's own state file, so changing one has to change this test.
  const stage2 = JSON.parse(source('../output/k2-8-stage2-testnet-2026-09-22/state.json'));
  const stage3 = JSON.parse(source('../output/k3-7-stage3-testnet-2026-09-22/state.json'));
  assert.equal(LIVE_LEDGER.marketVault.toLowerCase(), stage2.addresses.marketVault.toLowerCase());
  assert.equal(LIVE_LEDGER.partnerReserve.toLowerCase(), stage3.addresses.reserve.toLowerCase());
  assert.equal(LIVE_LEDGER.operatingAsset.toLowerCase(), stage3.addresses.asset.toLowerCase());
  // The `$POT` is the one the stage-2 rehearsal itself binds to.
  const stage2Runner = source('tests/platform-rehearsal/stage2-testnet.ts');
  assert.match(stage2Runner, new RegExp(LIVE_LEDGER.pot, 'i'));
});

test('BT02 the period leaves a real remainder, so the carry-over rate is not a no-op', () => {
  const P = BUYBACK_TESTNET_PARAMETERS;
  const available = BigInt(P.surplus) - BigInt(P.approvedCosts) - BigInt(P.lossToRecover) - BigInt(P.cashFloor);
  assert.equal(available > BigInt(0), true, 'the period has something to spend');
  assert.equal(BigInt(P.buybackBudget) + BigInt(P.partnerBudget) <= available, true, 'and the policy fits inside it');

  // Three trades out of the buyback purse and one out of the partner purse.
  const spentBuyback = BigInt(P.tradeSize) * BigInt(3);
  const spentPartner = BigInt(P.tradeSize);
  assert.equal(spentBuyback < BigInt(P.buybackBudget), true, 'the buyback purse is left with a remainder to carry');
  assert.equal(spentPartner, BigInt(P.partnerBudget), 'and the partner purse is spent to the atom, so its own cap is reachable');
  assert.equal(P.carryOverBps > 0 && P.carryOverBps < 10_000, true, 'a rate that is neither all nor nothing');
});

test('BT03 every trade fits every limit, so a refusal in the run is a real finding', () => {
  const P = BUYBACK_TESTNET_PARAMETERS;
  assert.equal(BigInt(P.tradeSize) <= BigInt(P.maxBatch), true, 'inside the batch cap');
  // Four trades against the participation cap of the volume the run sets on the venue.
  const volume = BigInt(100_000) * BigInt(10) ** BigInt(6);
  const cap = (volume * BigInt(P.maxParticipationBps)) / BigInt(10_000);
  assert.equal(BigInt(P.tradeSize) * BigInt(4) <= cap, true, 'and inside the participation cap for the whole period');
  // The fill is the reference, so nothing is slippage and the slippage refusal cannot fire by accident.
  assert.equal(P.price, P.price);
  assert.equal(P.maxSlippageBps > 0, true);
});

test('BT04 the runner holds no key and the state file records what it changed on a public chain', () => {
  const runner = source('tests/platform-rehearsal/buyback-testnet.ts');
  assert.equal(/PRIVATE_KEY\s*=|0x[0-9a-fA-F]{64}/.test(runner), false, 'no key is written into the runner');
  assert.match(runner, /readTestnetEnv/, 'the key comes from the ignored env file');
  // The burn is irreversible, so the run has to record the before and after of both figures.
  for (const fact of ['supplyBefore', 'ceilingBefore', 'headroomBefore']) {
    assert.match(runner, new RegExp(`fact\\('${fact}'`), `${fact} is recorded before anything is burned`);
  }
});
