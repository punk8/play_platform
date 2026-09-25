import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  LIVE, STAGE2_TESTNET_PARAMETERS, prepareLocalFixture, renderStage2TestnetReport,
} from '../tests/platform-rehearsal/stage2-testnet.ts';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('S2T01 the live addresses this run binds to are the ones the records name', () => {
  // A wrong address here would deploy a rehearsal against the wrong token and prove nothing. These four come
  // from the card-17 deployment record and the chain checklist; changing one has to change this test.
  const state = JSON.parse(source('../output/card17-testnet-2026-09-22/state.json'));
  assert.equal(LIVE.pot.toLowerCase(), state.deploy.addresses.pot);
  assert.equal(LIVE.epochs.toLowerCase(), state.deploy.addresses.epochs);
  assert.equal(LIVE.salePrincipalLine.toLowerCase(), state.deploy.addresses.saleEscrow);
  assert.equal(LIVE.initialPolLine.toLowerCase(), state.deploy.addresses.polEscrow);
  // The testnet WETH was verified from this machine on 2026-09-22 and recorded in the plan's appendix C. The
  // plan's file name is not written out here: implementation files carry no Han text (english-only.test.mjs).
  const root = new URL('../../', import.meta.url);
  const plan = readdirSync(root).find(name => name.startsWith('PLAY402_Playpot') && name.endsWith('.md'));
  assert.ok(plan, 'the platform development plan is where the chain facts are recorded');
  assert.match(readFileSync(new URL(plan, root), 'utf8'), new RegExp(LIVE.weth, 'i'));
});

test('S2T02 the price is deliberately not a round number, so the settlement has a remainder to place', () => {
  assert.equal(BigInt(STAGE2_TESTNET_PARAMETERS.priceWei) % BigInt(10_000) !== BigInt(0), true);
  const total = BigInt(STAGE2_TESTNET_PARAMETERS.priceWei) * BigInt(700);
  const shares = [4_000, 3_000, 2_000].map(bps => (total * BigInt(bps)) / BigInt(10_000));
  const last = total - shares.reduce((sum, share) => sum + share, BigInt(0));
  assert.equal(shares.reduce((sum, share) => sum + share, BigInt(0)) + last, total, 'the four shares are the whole');
});

test('S2T03 sale A clears its floor and sale B cannot', () => {
  const P = STAGE2_TESTNET_PARAMETERS;
  const soldA = P.buyers.reduce((sum, buyer) => sum + buyer.seatsA, 0);
  const soldB = P.buyers.reduce((sum, buyer) => sum + buyer.seatsB, 0);
  assert.ok(soldA >= P.saleA.softCapSeats, 'A settles');
  assert.ok(soldB > 0 && soldB < P.saleB.softCapSeats, 'B fails with money in it, so there is something to refund');
  for (const buyer of P.buyers) {
    assert.ok(buyer.seatsA <= buyer.maxSeats && buyer.seatsB <= buyer.maxSeats, `${buyer.role} stays inside its leaf`);
  }
  assert.ok(P.saleA.seatsForSale + P.saleB.seatsForSale <= P.seatCap, 'both reservations fit under the cap');
});

test('S2T04 the fixture and the clock hook are closed to anything but loopback', async () => {
  await assert.rejects(
    () => prepareLocalFixture({ envFile: fileURLToPath(new URL('../../x402/.env.testnet', import.meta.url)) }),
    /loopback/,
    'the fixture refuses a public RPC',
  );
  const runner = source('tests/platform-rehearsal/stage2-testnet.ts');
  assert.match(runner, /const loopback = \['localhost', '127\.0\.0\.1', '\[::1\]'\]\.includes\(new URL\(env\.rpcUrl\)\.hostname\);/);
  assert.match(runner, /const testClient = loopback \? createTestClient/, 'there is no test client at all on a public RPC');
  assert.match(runner, /if \(testClient\) \{/, 'and the clock is only moved when one exists');
});

test('S2T05 the report names every check and says plainly when one failed', () => {
  const rendered = renderStage2TestnetReport({
    version: 1, mode: 'public-testnet', executionKind: 'stage-2-acceptance', startedAt: 'now', chainId: 46630,
    rpcUrl: '', explorerUrl: '', parameters: STAGE2_TESTNET_PARAMETERS, accounts: {}, addresses: { seats: '0x1' },
    schedule: {}, phases: {}, facts: {}, txs: [], checks: [{ check: 'a', ok: true, detail: 'd' }, { check: 'b', ok: false, detail: 'e' }],
    status: 'failed', failures: ['b: e'], log: [],
  });
  assert.match(rendered, /\| a \| ok \| d \|/);
  assert.match(rendered, /\| b \| \*\*FAIL\*\* \| e \|/);
  assert.match(rendered, /1 of 2 checks passed/);
  assert.match(rendered, /## Failures/);
});
