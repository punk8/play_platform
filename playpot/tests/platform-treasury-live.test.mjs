import test from 'node:test';
import assert from 'node:assert/strict';
import { foldPositions } from '../src/lib/platform/treasury-live.ts';

const NOW = 1_800_000_000n;
const position = (state, seats, unwithdrawnSeats, exitingSeats, minLockEnd, eligible) => ({
  houseId: 1n, seats, unwithdrawnSeats, principal: unwithdrawnSeats * 1000n * 10n ** 18n, exitingSeats, activateAt: 0n, activatedAt: 0n, minLockEnd, exitReadyAt: 0n, state, eligible,
});

test('TL01 the seat counters fold every batch state: a partly withdrawn batch keeps earning, and closed counts the seats withdrawn', () => {
  const fold = foldPositions([
    position(0, 2n, 2n, 0n, 0n, 0n), // pending: not opened yet
    position(1, 3n, 3n, 0n, NOW + 100n, 3n), // active, inside its minimum lock
    position(2, 6n, 6n, 2n, NOW - 1n, 4n), // exiting two of six
    position(3, 5n, 3n, 0n, NOW - 1n, 3n), // withdrew two of five; the other three still earn (SeatController.eligibleSeats)
    position(4, 4n, 0n, 0n, NOW - 1n, 0n), // closed: all four withdrawn
  ], NOW);
  assert.equal(fold.active, 10n, '3 + 4 + 3: the withdrawn batch is not dropped');
  assert.equal(fold.withdrawn, 6n, '2 + 4, whatever the state');
  assert.equal(fold.lockedSeats, 3n);
  assert.equal(fold.pendingSeats, 2n);
  assert.equal(fold.nextUnlock, NOW + 100n);
});

test('TL02 with no position every counter is zero and there is no unlock', () => {
  assert.deepEqual(foldPositions([], NOW), { active: 0n, withdrawn: 0n, lockedSeats: 0n, pendingSeats: 0n, nextUnlock: null });
});
