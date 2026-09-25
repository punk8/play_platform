import test from 'node:test';
import assert from 'node:assert/strict';
import { salePhase } from '../src/lib/platform/stage2.ts';

const terms = { saleStart: 1_000, saleEnd: 2_000 };

test('SP01 the sale is described by its window, not only by the contract state that lags it', () => {
  assert.deepEqual(salePhase({ state: 'draft', open: false, blockTimestamp: 500, terms: null }), { label: 'Terms not frozen', kind: 'off' });
  // Frozen before the window: the contract says "frozen", the visitor is told when it opens.
  assert.deepEqual(salePhase({ state: 'frozen', open: false, blockTimestamp: 500, terms }), { label: 'Terms frozen · opens soon', kind: 'off' });
  // Inside the window the contract still says "frozen" until the first subscription.
  assert.deepEqual(salePhase({ state: 'frozen', open: true, blockTimestamp: 1_500, terms }), { label: 'Sale open', kind: 'live' });
  // After the window the contract still says "open" until someone settles it.
  assert.deepEqual(salePhase({ state: 'open', open: false, blockTimestamp: 2_500, terms }), { label: 'Window closed · awaiting settlement', kind: 'off' });
  assert.deepEqual(salePhase({ state: 'settled', open: false, blockTimestamp: 2_500, terms }), { label: 'Settled', kind: 'done' });
  assert.deepEqual(salePhase({ state: 'failed', open: false, blockTimestamp: 2_500, terms }), { label: 'Did not reach the floor', kind: 'off' });
});
