import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  openSeason, confirmRound, recordPayment, recordPaymentFailure,
  fdnAvailable, transferToFdn, custodySufficient, SeasonBudgetError,
} from '../src/adapters/season-budget/index.ts';

const RULES = 'playpot-v1.3-20260909';
const vectors = JSON.parse(await readFile(new URL('./playpot-v13-vectors.json', import.meta.url), 'utf8'));
const byId = id => vectors.cases.find(c => c.id === id);

const T = 10n ** 18n;
const B = 578880n * T;
const CAP1 = (B * 32n) / 945n;               // D0, the first-tier cap

const season = (budget = B, reserved = B) =>
  openSeason({ seasonId: 'genesis', budgetAtoms: String(budget), reservedAtoms: String(reserved), rulesVersion: RULES });

const invariants = s => {
  assert.equal(BigInt(s.confirmedAtoms), BigInt(s.paidAtoms) + BigInt(s.owedAtoms), 'I1  C = A + M');
  assert.ok(BigInt(s.confirmedAtoms) + BigInt(s.reservedAtoms) + BigInt(s.fdnAtoms) <= BigInt(s.budgetAtoms), 'I2  C+P+F <= B');
  for (const key of ['confirmedAtoms', 'paidAtoms', 'owedAtoms', 'reservedAtoms', 'fdnAtoms']) {
    assert.ok(BigInt(s[key]) >= 0n, `I3  ${key} >= 0`);
  }
  assert.equal(custodySufficient(s), true, 'custody assertion');
};

function expectError(operation, code) {
  assert.throws(operation, error => {
    assert.ok(error instanceof SeasonBudgetError);
    assert.equal(error.name, 'SeasonBudgetError');
    if (code) assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected field: ${String(key)}`);
    }
    return true;
  });
}

test('SB01 C = A + M survives any operation sequence', () => {
  let s = season();
  invariants(s);
  s = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1 / 2n) });
  invariants(s);
  s = recordPayment({ state: s, amountAtoms: String(CAP1 / 4n) });
  invariants(s);
  s = recordPaymentFailure({ state: s });
  invariants(s);
  s = confirmRound({ state: s, roundId: 2, roundCapAtoms: String(CAP1), committedAtoms: '0' });
  invariants(s);
  s = recordPayment({ state: s, amountAtoms: String(CAP1 / 4n) });
  invariants(s);
  // CAP1/2 is odd, so two payments of floor(CAP1/4) leave exactly one atom owed.
  const halved = CAP1 / 2n;
  const quarter = CAP1 / 4n;
  assert.equal(BigInt(s.paidAtoms), quarter * 2n);
  assert.equal(BigInt(s.owedAtoms), halved - quarter * 2n);
  assert.equal(BigInt(s.owedAtoms), 1n, 'the odd-atom remainder stays owed rather than vanishing');
});

test('SB02 confirmRound updates C, M and P atomically and refuses a repeat', () => {
  const s0 = season();
  const s1 = confirmRound({ state: s0, roundId: 7, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1 - 5n) });
  assert.equal(s1.confirmedAtoms, String(CAP1 - 5n));
  assert.equal(s1.owedAtoms, String(CAP1 - 5n));
  assert.equal(s1.paidAtoms, '0');
  assert.equal(BigInt(s1.reservedAtoms), B - CAP1);
  assert.deepEqual(s1.confirmedRounds, [7]);
  assert.deepEqual(s0.confirmedRounds, [], 'the input state is not mutated');

  expectError(() => confirmRound({ state: s1, roundId: 7, roundCapAtoms: String(CAP1), committedAtoms: '1' }),
    'ROUND_ALREADY_CONFIRMED');
  // committed can never exceed the round cap
  expectError(() => confirmRound({ state: s1, roundId: 8, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1 + 1n) }),
    'COMMITTED_EXCEEDS_ROUND_CAP');
});

test('SB03 recordPayment moves M to A and leaves C, P and F alone', () => {
  let s = season();
  s = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1) });
  const before = s;
  const after = recordPayment({ state: s, amountAtoms: String(CAP1 / 3n) });
  assert.equal(after.confirmedAtoms, before.confirmedAtoms, 'C unchanged');
  assert.equal(after.reservedAtoms, before.reservedAtoms, 'P unchanged');
  assert.equal(after.fdnAtoms, before.fdnAtoms, 'F unchanged');
  assert.equal(BigInt(after.paidAtoms), CAP1 / 3n);
  assert.equal(BigInt(after.owedAtoms), CAP1 - CAP1 / 3n);
  invariants(after);
  expectError(() => recordPayment({ state: after, amountAtoms: String(CAP1) }), 'PAYMENT_EXCEEDS_OWED');
});

test('SB04 a failed payment changes nothing and keeps the amount owed', () => {
  let s = season();
  s = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1) });
  const retried = recordPaymentFailure({ state: s });
  assert.deepEqual(retried, s);
  assert.notEqual(retried, s, 'a new frozen object is returned');
  assert.equal(retried.owedAtoms, String(CAP1), 'the liability is preserved for retry');
});

test('SB05 nothing is available to the FDN before the season ends', () => {
  const s = season();
  assert.equal(fdnAvailable({ state: s, seasonEnded: false }), '0');
  expectError(() => transferToFdn({ state: s, amountAtoms: '1', seasonEnded: false }), 'SEASON_NOT_ENDED');

  // A fully reserved season would report zero anyway, so use one with a real unreserved surplus:
  // the answer must still be zero purely because the season has not ended.
  const surplus = season(B, CAP1);
  assert.ok(BigInt(surplus.budgetAtoms) - BigInt(surplus.reservedAtoms) > 0n, 'this fixture needs a surplus');
  assert.equal(fdnAvailable({ state: surplus, seasonEnded: false }), '0',
    'an unfinished season releases nothing even when a surplus exists');
  assert.equal(BigInt(fdnAvailable({ state: surplus, seasonEnded: true })), B - CAP1,
    'the same state releases the surplus once the season has ended');
  expectError(() => transferToFdn({ state: surplus, amountAtoms: '1', seasonEnded: false }), 'SEASON_NOT_ENDED');
});

test('SB06 after the season ends F_available = B - C - P - F', () => {
  let s = season(B, CAP1 * 2n);
  s = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1 / 2n) });
  const available = BigInt(fdnAvailable({ state: s, seasonEnded: true }));
  assert.equal(available, B - BigInt(s.confirmedAtoms) - BigInt(s.reservedAtoms) - BigInt(s.fdnAtoms));
  assert.ok(available >= 0n);
  const moved = transferToFdn({ state: s, amountAtoms: String(available), seasonEnded: true });
  assert.equal(BigInt(moved.fdnAtoms), available);
  assert.equal(fdnAvailable({ state: moved, seasonEnded: true }), '0');
  invariants(moved);
  expectError(() => transferToFdn({ state: moved, amountAtoms: '1', seasonEnded: true }), 'FDN_AMOUNT_EXCEEDS_AVAILABLE');
});

test('SB07 confirming a late round after an FDN transfer releases exactly D_r - R_total', () => {
  let s = season(B, CAP1 * 2n);
  // Round 1 confirmed, round 2 still reserved.
  s = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1) });
  const firstAvailable = BigInt(fdnAvailable({ state: s, seasonEnded: true }));
  s = transferToFdn({ state: s, amountAtoms: String(firstAvailable), seasonEnded: true });
  assert.equal(fdnAvailable({ state: s, seasonEnded: true }), '0');

  const committed = CAP1 / 4n;
  s = confirmRound({ state: s, roundId: 2, roundCapAtoms: String(CAP1), committedAtoms: String(committed) });
  assert.equal(BigInt(fdnAvailable({ state: s, seasonEnded: true })), CAP1 - committed,
    'the newly released amount is exactly D_r - R_total');
  invariants(s);
});

test('SB08 an under-funded season fails the assertion instead of shrinking rewards', () => {
  // B - C - F >= P >= D_r must hold before confirming.
  const thin = openSeason({
    seasonId: 'thin', budgetAtoms: String(CAP1 - 1n), reservedAtoms: String(CAP1 - 1n), rulesVersion: RULES,
  });
  expectError(() => confirmRound({ state: thin, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '0' }),
    'RESERVE_BELOW_ROUND_CAP');
  expectError(() => openSeason({
    seasonId: 'over', budgetAtoms: String(CAP1), reservedAtoms: String(CAP1 + 1n), rulesVersion: RULES,
  }), 'RESERVE_EXCEEDS_BUDGET');
});

test('SB09 the custody assertion holds across a long mixed sequence', () => {
  let s = season(B, CAP1 * 3n);
  for (const roundId of [1, 2, 3]) {
    s = confirmRound({ state: s, roundId, roundCapAtoms: String(CAP1), committedAtoms: String(CAP1 / 3n) });
    invariants(s);
    s = recordPayment({ state: s, amountAtoms: String(CAP1 / 9n) });
    invariants(s);
    s = recordPaymentFailure({ state: s });
    invariants(s);
  }
  s = transferToFdn({ state: s, amountAtoms: String(BigInt(fdnAvailable({ state: s, seasonEnded: true })) / 2n), seasonEnded: true });
  invariants(s);
});

test('SB10 the low-volume season reproduces the documented totals', () => {
  const e11 = byId('E11').expected;
  let s = season();
  let userTotal = 0n;
  for (let roundId = 1; roundId <= 90; roundId++) {
    const k = BigInt(Math.floor((roundId - 1) / 15));
    const cap = ((B * 32n) / 945n) / 2n ** k;
    const perRound = BigInt(byId('E01').expected.committedQuantityAtoms);  // 1 U at 9% and P0
    s = confirmRound({ state: s, roundId, roundCapAtoms: String(cap), committedAtoms: String(perRound) });
    userTotal += perRound;
  }
  assert.equal(String(userTotal), e11.userTotalAtoms, 'user total over 90 rounds');
  assert.equal(s.confirmedAtoms, e11.userTotalAtoms);
  assert.equal(s.reservedAtoms, '30', 'the 30-atom shortfall stays reserved');
  const available = BigInt(fdnAvailable({ state: s, seasonEnded: true }));
  assert.equal(available, BigInt(e11.fdnAvailableAtoms) - 30n,
    'FDN gets the budget minus user rewards, minus the 30 atoms the caps never covered');
  invariants(s);
});

test('SB11 state shape is exact, frozen and inputs are never mutated', () => {
  const s = season();
  assert.deepEqual(Object.keys(s).sort(), [
    'budgetAtoms', 'confirmedAtoms', 'confirmedRounds', 'executionKind', 'fdnAtoms',
    'owedAtoms', 'paidAtoms', 'reservedAtoms', 'rulesVersion', 'schemaVersion', 'seasonId',
  ]);
  assert.ok(Object.isFrozen(s));
  assert.ok(Object.isFrozen(s.confirmedRounds));
  assert.throws(() => { s.confirmedRounds.push(1); }, TypeError);
  const next = confirmRound({ state: s, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '1' });
  assert.deepEqual(s.confirmedRounds, []);
  assert.ok(Object.isFrozen(next));
});

test('SB12 malformed input is rejected without echoing it', () => {
  expectError(() => openSeason(null));
  expectError(() => openSeason({ seasonId: 'x', budgetAtoms: '-1', reservedAtoms: '0', rulesVersion: RULES }));
  expectError(() => openSeason({ seasonId: '', budgetAtoms: '1', reservedAtoms: '0', rulesVersion: RULES }));
  expectError(() => openSeason({ seasonId: 'x', budgetAtoms: '1', reservedAtoms: '0', rulesVersion: 'v1.2' }),
    'UNSUPPORTED_RULES_VERSION');
  const s = season();
  for (const bad of [0, -1, 1.5, NaN, '1', null]) {
    expectError(() => confirmRound({ state: s, roundId: bad, roundCapAtoms: String(CAP1), committedAtoms: '0' }));
  }
  // A structurally identical copy must be accepted: states are plain data and must survive a round trip.
  assert.ok(confirmRound({ state: { ...s }, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '0' }));
  expectError(() => confirmRound({ state: { ...s, confirmedAtoms: '5' }, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '0' }),
    'INVALID_SEASON_STATE');
  expectError(() => confirmRound({ state: { ...s, seasonId: 123 }, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '0' }),
    'INVALID_SEASON_STATE');
  expectError(() => confirmRound({ state: { ...s, rulesVersion: 'playpot-v1.2' }, roundId: 1, roundCapAtoms: String(CAP1), committedAtoms: '0' }),
    'INVALID_SEASON_STATE');
  expectError(() => recordPayment({ state: s, amountAtoms: '-1' }));
});
