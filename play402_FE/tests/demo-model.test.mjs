import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemo, roundStats, leaderboard, buyTickets, settleRound, nextRound, claimPrize, renamePlayer, restoreDemo, periodStart } from '../src/lib/demo/model.ts';

const now = Date.UTC(2026, 8, 5, 12);
test('fixtures and round totals are internally consistent', () => {
  const s = createDemo(now);
  assert.equal(s.balance, 1000);
  assert.equal(roundStats(s).yours, 20);
  assert.equal(roundStats(s).tickets, 6730);
  for (const r of s.results) {
    assert.equal(r.tickets, s.entries.filter((e) => e.roundId === r.roundId).reduce((n, e) => n + e.tickets, 0));
    assert.equal(r.prize, Math.round(r.tickets * .65 * 100) / 100);
  }
});
test('buy updates balance, current round and all three boards', () => {
  const s = createDemo(now);
  const next = buyTickets(s, 50, now + 1, 'purchase-a');
  assert.equal(next.balance, 950);
  assert.equal(roundStats(next).yours, 70);
  for (const period of ['daily', 'weekly', 'all-time']) {
    assert.equal(leaderboard(next, period, now + 1).find((p) => p.id === 'you').amount,
      leaderboard(s, period, now + 1).find((p) => p.id === 'you').amount + 50);
  }
  assert.equal(s.balance, 1000, 'pure transition preserves prior state');
});
test('duplicate purchase cannot debit twice, even when balance is exhausted', () => {
  const s = buyTickets(createDemo(now), 1000, now, 'once');
  assert.equal(buyTickets(s, 1000, now, 'once'), s);
});
test('reject invalid and unaffordable quantities', () => {
  for (const qty of [0, -1, 1.5, 1001, NaN, Infinity]) assert.throws(() => buyTickets(createDemo(now), qty, now, 'bad'));
  const s = buyTickets(createDemo(now), 999, now, 'first');
  assert.throws(() => buyTickets(s, 2, now, 'second'), /Not enough/);
});
test('entry cutoff is enforced at the exact closing time', () => {
  const s = createDemo(now);
  assert.throws(() => buyTickets(s, 1, s.closesAt, 'late'), /closed/);
  assert.equal(buyTickets(s, 1, s.closesAt - 1, 'ontime').balance, 999);
});
test('weighted selection covers first, boundary and last ticket', () => {
  const s = createDemo(now);
  assert.equal(settleRound(s, 0, now).results[0].winnerId, 'nova');
  assert.equal(settleRound(s, 1240 / 6730, now).results[0].winnerId, 'mint');
  assert.equal(settleRound(s, .999999, now).results[0].winnerId, 'you');
});
test('settling cannot run twice or accept more entries', () => {
  const s = settleRound(createDemo(now), .5, now);
  assert.throws(() => settleRound(s, .5, now), /already/);
  assert.throws(() => buyTickets(s, 1, now, 'closed'), /closed/);
  for (const random of [-1, 1, NaN, Infinity]) assert.throws(() => settleRound(createDemo(now), random, now));
});
test('next round preserves history and starts with zero tickets', () => {
  const s = nextRound(settleRound(createDemo(now), .5, now), now);
  assert.equal(s.roundId, 25);
  assert.equal(roundStats(s).tickets, 0);
  assert.equal(s.results.length, 3);
  assert.throws(() => settleRound(s, .3, now), /at least one/);
  assert.throws(() => nextRound(createDemo(now), now), /Settle/);
});
test('own prize is claimable exactly once', () => {
  const s = settleRound(createDemo(now), .99999, now);
  const next = claimPrize(s, 24);
  assert.equal(next.balance, 5374.5);
  assert.throws(() => claimPrize(next, 24));
  assert.throws(() => claimPrize(settleRound(createDemo(now), 0, now), 24));
});
test('period boundaries use UTC days and Monday weeks', () => {
  assert.equal(periodStart('daily', now), Date.UTC(2026, 8, 5));
  assert.equal(periodStart('weekly', now), Date.UTC(2026, 7, 31));
  assert.equal(periodStart('weekly', Date.UTC(2026, 8, 7)), Date.UTC(2026, 8, 7));
  const s = createDemo(now);
  assert.equal(leaderboard(s, 'daily', Date.UTC(2026, 8, 6)).find((p) => p.id === 'you').amount, 0);
  assert.equal(leaderboard(s, 'all-time', now).find((p) => p.id === 'you').amount, 220);
  assert.notDeepEqual(leaderboard(s, 'weekly', now), leaderboard(s, 'all-time', now));
});
test('nickname validates characters, length and fixture collisions', () => {
  assert.equal(renamePlayer(createDemo(now), ' Caf\u00e9 Player ').nickname, 'Caf\u00e9 Player');
  for (const name of ['x', '<script>', 'NovaFox', 'x'.repeat(21)]) assert.throws(() => renamePlayer(createDemo(now), name));
});
test('storage round-trip and corrupt storage fallbacks', () => {
  const s = createDemo(now);
  assert.deepEqual(restoreDemo(JSON.stringify(s)), s);
  for (const raw of [null, 'oops', '{}', 'null', JSON.stringify({ ...s, balance: -1 }), JSON.stringify({ ...s, entries: [null] }), JSON.stringify({ ...s, nickname: '<script>' })]) assert.equal(restoreDemo(raw), null);
});
