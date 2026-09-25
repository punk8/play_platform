import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DISTRIBUTION_STATES, ROUND_STATES, STAGE3_SCAN_LIMIT, votingOpen } from '../src/lib/platform/stage3.ts';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('S3-01 the state names are in the contracts\' own order', () => {
  // A mismatch here would label a funded root "confirmed" on the page, which is the worst kind of wrong.
  const manager = source('../x402/src/platform/PartnerDistributionManager.sol');
  const managerEnum = manager.slice(manager.indexOf('enum Status'), manager.indexOf('}', manager.indexOf('enum Status')));
  assert.deepEqual(managerEnum.match(/\b(None|Proposed|Funded|Confirmed|Voided)\b/g).map(name => name.toLowerCase()), [...DISTRIBUTION_STATES]);
  const governor = source('../x402/src/platform/GrowthBudgetGovernor.sol');
  const roundEnum = governor.slice(governor.indexOf('enum Status'), governor.indexOf('}', governor.indexOf('enum Status')));
  assert.deepEqual(roundEnum.match(/\b(None|Voting|Decided|Failed|Voided)\b/g).map(name => name.toLowerCase()), [...ROUND_STATES]);
});

test('S3-02 stage 3 is all-or-nothing, so a page never shows half a round', () => {
  const config = source('src/lib/platform/config.ts');
  const body = config.slice(config.indexOf('export function stage3Config'));
  assert.match(body, /if \(!chainId \|\| !distributions \|\| !growth \|\| !houses \|\| !seatPower\) return null;/);
  // And the stage-1 ledger must not start needing the stage-3 addresses.
  const start = config.indexOf('export function platformConfig');
  const platform = config.slice(start, config.indexOf('\nexport ', start + 1));
  for (const name of ['NEXT_PUBLIC_PLATFORM_DISTRIBUTIONS', 'NEXT_PUBLIC_PLATFORM_GROWTH']) {
    assert.equal(platform.includes(name), false, `${name} is not part of the stage-1 ledger`);
  }
});

test('S3-03 the allocation route is default-deny and serves nothing but the proof', () => {
  const route = source('src/app/api/platform/operating/[address]/route.ts');
  assert.match(route, /if \(!store\) return NextResponse\.json\(\{ error: 'No allocation set is published\.', published: false \}/);
  assert.match(route, /mine = await store\.partnerAllocationsFor\(address\)/, 'only this wallet\'s own lines');
  const published = source('src/lib/platform/published.ts');
  assert.match(published, /eq\(partnerAllocations\.beneficiary, beneficiary\.toLowerCase\(\)\)/, 'the database filters by wallet');
  assert.match(published, /filter\(item => item\.beneficiary === wallet\)/, 'and so does the file store');
  // Nothing about why a beneficiary is in the set ever leaves the operator.
  for (const field of ['region', 'kyc', 'subjectId', 'excluded', 'reason']) {
    assert.equal(route.includes(field), false, `${field} never leaves the operator`);
  }
});

test('S3-04 both wallet actions are simulated before the wallet is asked', () => {
  const action = source('src/components/platform/wallet-action.ts');
  assert.match(action, /simulateContract/);
  assert.match(action, /writeContractAsync\(request\)/, 'only the simulated request is ever sent');
  const partner = source('src/components/platform/partner-claims.tsx');
  const support = source('src/components/platform/support-panel.tsx');
  assert.match(partner, /functionName: 'claim'/, 'the operating tab can claim');
  assert.match(support, /functionName: 'vote'/, 'the round can be voted on');
  // The chain comes from the request-time public config, never from the browser's (empty) environment.
  assert.match(partner, /useWalletAction\(pub\.chainId/);
  assert.match(support, /useWalletAction\(pub\.chainId/);
});

test('S3-05 a related party cannot be voted for, and the page says so rather than hiding the row', () => {
  const support = source('src/components/platform/support-panel.tsx');
  assert.match(support, /project\.relatedToYou \? <Status kind="error">Related · you abstain<\/Status>/);
  // The weight of a related project is never added to what is cast, and never sent.
  assert.match(support, /if \(!raw \|\| project\.relatedToYou\) return sum;/);
  assert.match(support, /round\.projects\.filter\(project => !project\.relatedToYou/);
});

test('S3-06 a vote replaces the previous one, and the page says that too', () => {
  const support = source('src/components/platform/support-panel.tsx');
  assert.match(support, /voting again replaces all of it/);
  assert.match(support, /Your vote replaced whatever this House had cast before/);
  // The contract is what makes that true; the page only reports it.
  const governor = source('../x402/src/platform/GrowthBudgetGovernor.sol');
  assert.match(governor, /_clearVote\(roundId, houseId, round\);/);
});

test('S3-07 the remainder is shown as its own column, never folded into a total', () => {
  const page = source('src/app/(platform)/distributions/page.tsx');
  assert.match(page, /\{ key: 'remainder', label: 'Remainder', numeric: true \}/);
  assert.match(page, /it stays in the reserve for the next period/);
  // And an allocation that cannot be delivered is still owed, not gone.
  assert.match(source('src/components/platform/partner-claims.tsx'), /An allocation never expires/);
});

test('S3-08 both pages keep their not-open state until stage 3 is configured, and say when the chain fails', () => {
  for (const path of ['src/app/(platform)/support/page.tsx', 'src/app/(platform)/distributions/page.tsx']) {
    const page = source(path);
    assert.match(page, /const stage3 = stage3Config\(\);/);
    assert.match(page, /export const dynamic = 'force-dynamic'/, `${path} is read on every request`);
    assert.match(page, /The chain could not be read/, `${path} makes a failed read its own state`);
  }
});

test('S3-09 a scan that hits its bound says so instead of showing part of a list', () => {
  assert.ok(STAGE3_SCAN_LIMIT > 0);
  const stage3 = source('src/lib/platform/stage3.ts');
  assert.match(stage3, /const truncated = total > STAGE3_SCAN_LIMIT;/);
  assert.match(source('src/app/(platform)/distributions/page.tsx'), /operating\.truncated/);
});

test('S3-10 votingOpen reads the chain\'s clock, not the browser\'s', () => {
  const base = { state: 'voting', blockTimestamp: 100, votingStart: 50, votingEnd: 150 };
  assert.equal(votingOpen(base), true);
  assert.equal(votingOpen({ ...base, blockTimestamp: 49 }), false, 'before the window');
  assert.equal(votingOpen({ ...base, blockTimestamp: 150 }), false, 'the end is exclusive, as on chain');
  assert.equal(votingOpen({ ...base, state: 'decided' }), false);
  assert.equal(votingOpen(null), false);
  assert.equal(source('src/lib/platform/stage3.ts').includes('Date.now()'), false, 'no browser clock anywhere');
});
