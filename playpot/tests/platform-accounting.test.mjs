import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformLedgerError, epochLedger, ledgerSeries } from '../src/lib/platform/accounting.ts';

const policy = { retainedBps: 4000, buybackBps: 2000, polBps: 1000, growthBps: 1000, partnerBps: 2000 };
const base = {
  epochId: 3,
  contributionsAtoms: '1000',
  realizedNetAtoms: '-100',
  costsAtoms: '200',
  unrecoveredLossAtoms: '50',
  reserveTopUpAtoms: '100',
  approvedRetainedAtoms: '300',
  policy,
};

function expectError(fn, code) {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  assert.ok(caught instanceof PlatformLedgerError, `expected PlatformLedgerError, got ${caught}`);
  assert.equal(caught.code, code);
  assert.match(caught.message, /^[ -~]+$/);
}

test('PA01 F_new and F_available follow V0.4 p16 and the policy splits F_available by basis points', () => {
  const ledger = epochLedger(base);
  assert.equal(ledger.fNewAtoms, '550');
  assert.equal(ledger.fAvailableAtoms, '850');
  assert.deepEqual(ledger.budgets, { retainedAtoms: '340', buybackAtoms: '170', polAtoms: '85', growthAtoms: '85', partnerAtoms: '170' });
  assert.equal(ledger.unallocatedAtoms, '0');
  assert.equal(ledger.epochId, 3);
  assert.ok(Object.isFrozen(ledger) && Object.isFrozen(ledger.budgets));
});

test('PA02 the zero floor applies after the signed sum, and approved retained earnings cannot hide a loss', () => {
  const underwater = epochLedger({ ...base, contributionsAtoms: '0', realizedNetAtoms: '-500', approvedRetainedAtoms: '300', costsAtoms: '0', unrecoveredLossAtoms: '0', reserveTopUpAtoms: '0' });
  assert.equal(underwater.fNewAtoms, '0');
  assert.equal(underwater.fAvailableAtoms, '0');
  assert.deepEqual(Object.values(underwater.budgets), ['0', '0', '0', '0', '0']);
  const retainedOnly = epochLedger({ ...base, contributionsAtoms: '0', realizedNetAtoms: '0', costsAtoms: '0', unrecoveredLossAtoms: '0', reserveTopUpAtoms: '0', approvedRetainedAtoms: '300' });
  assert.equal(retainedOnly.fNewAtoms, '0');
  assert.equal(retainedOnly.fAvailableAtoms, '300', 'H alone is available when nothing else moved');
  const buffered = epochLedger({ ...base, reserveTopUpAtoms: '900' });
  assert.equal(buffered.fAvailableAtoms, '50', 'the reserve top-up is deducted before anything is allocated');
});

test('PA03 budgets floor and the remainder stays unallocated, so the sum never exceeds F_available', () => {
  const ledger = epochLedger({ ...base, contributionsAtoms: '1151', policy: { retainedBps: 3333, buybackBps: 3333, polBps: 3334, growthBps: 0, partnerBps: 0 } });
  assert.equal(ledger.fAvailableAtoms, '1001');
  // floor(1001 * 3334 / 10000) = 333 as well: three floors leave two atoms unallocated
  assert.deepEqual(ledger.budgets, { retainedAtoms: '333', buybackAtoms: '333', polAtoms: '333', growthAtoms: '0', partnerAtoms: '0' });
  assert.equal(ledger.unallocatedAtoms, '2');
  const sum = Object.values(ledger.budgets).reduce((total, value) => total + BigInt(value), 0n);
  assert.ok(sum <= BigInt(ledger.fAvailableAtoms));
});

test('PA04 malformed inputs are rejected with fixed codes', () => {
  expectError(() => epochLedger({ ...base, contributionsAtoms: '-1' }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger({ ...base, contributionsAtoms: '01' }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger({ ...base, realizedNetAtoms: '1.5' }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger({ ...base, policy: { ...policy, partnerBps: 10001 } }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger({ ...base, policy: { ...policy, retainedBps: 5000 } }), 'INVALID_LEDGER_POLICY');
  expectError(() => epochLedger({ ...base, extra: 1 }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger({ ...base, epochId: 0 }), 'INVALID_LEDGER_INPUT');
  expectError(() => epochLedger(null), 'INVALID_LEDGER_INPUT');
  const withoutPolicy = { ...base };
  delete withoutPolicy.policy;
  expectError(() => epochLedger(withoutPolicy), 'INVALID_LEDGER_INPUT');
});

test('PA05 a series sums the epochs and keeps their order', () => {
  const series = ledgerSeries([{ ...base, epochId: 2 }, { ...base, epochId: 1, contributionsAtoms: '2000' }]);
  assert.deepEqual(series.epochs.map(row => row.epochId), [1, 2]);
  assert.equal(series.totals.contributionsAtoms, '3000');
  assert.equal(series.totals.fAvailableAtoms, (850n + 1850n).toString());
  assert.equal(series.totals.budgets.partnerAtoms, (170n + 370n).toString());
  assert.ok(Object.isFrozen(series));
  expectError(() => ledgerSeries([{ ...base }, { ...base }]), 'INVALID_LEDGER_INPUT');
});

test('PA06 without a policy nothing is allocated: budgets are zero and F_available is carried unallocated', () => {
  const ledger = epochLedger({ ...base, policy: { retainedBps: 0, buybackBps: 0, polBps: 0, growthBps: 0, partnerBps: 0 } });
  assert.equal(ledger.fAvailableAtoms, '850');
  assert.deepEqual(Object.values(ledger.budgets), ['0', '0', '0', '0', '0']);
  assert.equal(ledger.unallocatedAtoms, '850');
});
