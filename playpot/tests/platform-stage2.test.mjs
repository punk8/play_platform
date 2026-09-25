import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eligibilityOpen, POSITION_STATES, SALE_STATES, SCAN_LIMIT } from '../src/lib/platform/stage2.ts';

const ZERO_HASH = `0x${'00'.repeat(32)}`;
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('S2-01 the state names are in the contracts\' own order', () => {
  // A mismatch here would label a settled sale "open" on the page, which is the worst kind of wrong.
  const sale = source('../x402/src/platform/GenesisSale.sol');
  const saleEnum = sale.slice(sale.indexOf('enum State'), sale.indexOf('}', sale.indexOf('enum State')));
  assert.deepEqual(saleEnum.match(/\b(Draft|Frozen|Open|Settled|Failed)\b/g).map(name => name.toLowerCase()), [...SALE_STATES]);
  const seats = source('../x402/src/platform/SeatController.sol');
  const seatEnum = seats.slice(seats.indexOf('enum State'), seats.indexOf('}', seats.indexOf('enum State')));
  assert.deepEqual(seatEnum.match(/\b(Pending|Active|Exiting|Withdrawn|Closed)\b/g).map(name => name.toLowerCase()), [...POSITION_STATES]);
});

test('S2-02 a sale with no eligibility root is closed to everyone', () => {
  assert.equal(eligibilityOpen(null), false, 'no terms, no subscribing');
  assert.equal(eligibilityOpen({ eligibilityRoot: ZERO_HASH }), false);
  assert.equal(eligibilityOpen({ eligibilityRoot: `0x${'11'.repeat(32)}` }), true);
});

test('S2-03 stage 2 is all-or-nothing, so a page never shows half a form', () => {
  const config = source('src/lib/platform/config.ts');
  const body = config.slice(config.indexOf('export function stage2Config'));
  assert.match(body, /if \(!chainId \|\| !sale \|\| !seats \|\| !houses \|\| !seatPower\) return null;/);
  // And the stage-1 ledger must not start needing the stage-2 addresses.
  const start = config.indexOf('export function platformConfig');
  const platform = config.slice(start, config.indexOf('\nexport ', start + 1));
  for (const name of ['NEXT_PUBLIC_PLATFORM_SALE', 'NEXT_PUBLIC_PLATFORM_SEATS', 'NEXT_PUBLIC_PLATFORM_HOUSES']) {
    assert.equal(platform.includes(name), false, `${name} is not part of the stage-1 ledger`);
  }
});

test('S2-04 every wallet write is simulated before it is sent, and a mined revert is reported as one', () => {
  const action = source('src/components/platform/wallet-action.ts');
  assert.match(action, /simulateContract/);
  assert.match(action, /writeContractAsync\(request\)/, 'only the simulated request is ever sent');
  assert.match(action, /waitForTransactionReceipt/);
  assert.match(action, /receipt\.status !== 'success'/);
  assert.match(action, /mined but reverted/);
  // The six actions of K2-6, by the names the plan gives them.
  const founding = source('src/components/platform/founding-panel.tsx');
  const house = source('src/components/platform/house-panel.tsx');
  for (const call of ['subscribe', 'claim', 'refund']) assert.match(founding, new RegExp(`functionName: '${call}'`), `the sale can ${call}`);
  for (const call of ['activate', 'requestExit', 'withdraw']) assert.match(house, new RegExp(`functionName: '${call}'`), `the House can ${call}`);
});

test('S2-05 the pages keep their not-open state until stage 2 is configured', () => {
  for (const path of ['src/app/(platform)/founding/page.tsx', 'src/app/(platform)/house/page.tsx']) {
    const page = source(path);
    assert.match(page, /const config = stage2Config\(\);/);
    assert.match(page, /if \(config !== null\)/, `${path} only goes live when every address is set`);
    assert.match(page, /export const dynamic = 'force-dynamic'/, `${path} is read on every request`);
    // The chain failing is its own state, not an empty page pretending nothing is there.
    assert.match(page, /could not be read/);
  }
});

test('S2-06 the eligibility route is default-deny and serves nothing sensitive', () => {
  const route = source('src/app/api/platform/eligibility/[address]/route.ts');
  assert.match(route, /if \(!store\) return NextResponse\.json\(\{ error: 'No eligibility list is published\.', published: false \}/);
  assert.match(route, /if \(!\(await store\.hasEligibility\(\)\)\) return NextResponse\.json\(\{ error: 'No eligibility list is published\.', published: false \}/);
  assert.match(route, /not in the published list/);
  // Only the cap, the proof and the root leave the server.
  const returned = route.slice(route.lastIndexOf('return NextResponse.json({ published: true'));
  for (const field of ['region', 'kyc', 'subjectId', 'excluded']) {
    assert.equal(returned.includes(field), false, `${field} never leaves the operator`);
  }
  assert.match(returned, /maxSeats: found\.maxSeats, proof: found\.proof/);
});

test('S2-07 a scan that hits its bound says so instead of showing part of a list', () => {
  const stage2 = source('src/lib/platform/stage2.ts');
  assert.ok(SCAN_LIMIT > 0);
  assert.match(stage2, /if \(Number\(allocationCount\) > SCAN_LIMIT\) truncated = true;/);
  assert.match(stage2, /if \(Number\(positionCount\) > SCAN_LIMIT\) truncated = true;/);
  for (const path of ['src/components/platform/founding-panel.tsx', 'src/components/platform/house-panel.tsx']) {
    assert.match(source(path), /truncated/, `${path} tells the reader when the list is partial`);
  }
});
