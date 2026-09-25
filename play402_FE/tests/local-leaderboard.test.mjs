import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLocalLeaderboard } from '../src/adapters/mock/local-leaderboard.ts';
import { parseLocalLeaderboard } from '../src/adapters/client/local-leaderboard-wire.ts';
import { boardHarness, boardInitialization } from './local-leaderboard-fixtures.mjs';
import { submitCommand, approveCommand, executeCommand } from './participation-fixtures.mjs';
import { participationReadKey } from '../src/adapters/mock/participation-read-model.ts';
import { createRequire } from 'node:module';

test('board aggregates repeated purchases, excludes zero tickets, and uses competition ranks 1,1,3', () => {
  const h = boardHarness(), before = h.ledger.read(), saved = h.store.checkpoints(h.scope);
  const result = buildLocalLeaderboard(h.store, h.scope);
  assert.deepEqual(result.items, [{ rank: 1, accountId: 'alice', ticketCount: '3' }, { rank: 1, accountId: 'bob', ticketCount: '3' }, { rank: 3, accountId: 'carol', ticketCount: '1' }]);
  assert.equal(result.round.round.totalTickets, '7');
  assert.deepEqual(h.ledger.read(), before); assert.deepEqual(h.store.checkpoints(h.scope), saved);
  assert.deepEqual(parseLocalLeaderboard(JSON.parse(JSON.stringify(result)), h.binding), result);
  assert.ok(Object.isFrozen(result.items) && Object.isFrozen(result.items[0]));
});
test('board keeps the saved ranking while source is behind, and changes only after explicit sync', () => {
  const h = boardHarness(), first = buildLocalLeaderboard(h.store, h.scope);
  h.buy('bob-more', '1', 'bob'); const before = h.ledger.read();
  const lag = buildLocalLeaderboard(h.store, h.scope);
  assert.equal(lag.round.freshness.state, 'behind'); assert.deepEqual(lag.items, first.items);
  assert.deepEqual(h.ledger.read(), before); h.model.sync();
  const current = buildLocalLeaderboard(h.store, h.scope);
  assert.equal(current.round.freshness.state, 'current');
  assert.deepEqual(current.items.map(x => [x.rank, x.accountId, x.ticketCount]), [[1, 'bob', '4'], [2, 'alice', '3'], [3, 'carol', '1']]);
});
test('missing projection is not an empty board; synchronized zero-ticket round is an empty board', () => {
  const pending = boardHarness(false); const emptyStore = { load: key => key.namespace === 'participation-read-model' ? null : pending.store.load(key) };
  assert.throws(() => buildLocalLeaderboard(emptyStore, pending.scope), { code: 'SOURCE_NOT_READY' });
  const h = boardHarness(false), result = buildLocalLeaderboard(h.store, h.scope);
  assert.deepEqual(result.items, []); assert.equal(result.round.round.totalTickets, '0');
});
test('waiting, approved, rejected and failed attempts never add effective board tickets', () => {
  const h = boardHarness(false);
  const pending = h.ledger.apply(submitCommand(h.scope, 'waiting')).transaction;
  const approved = h.ledger.apply(submitCommand(h.scope, 'approved')).transaction;
  h.ledger.apply(approveCommand(h.scope, approved, 'approve'));
  const rejected = h.ledger.apply(submitCommand(h.scope, 'rejected')).transaction;
  const rejection = { ...approveCommand(h.scope, rejected, 'reject'), decision: 'reject' }; delete rejection.amountAtoms;
  h.ledger.apply(rejection);
  h.advance(2000);
  h.ledger.apply(executeCommand(h.scope, approved, 'late', 1)); h.model.sync();
  assert.equal(h.ledger.read().transactions.find(x => x.ref.id === pending.ref.id).status, 'awaiting-confirmation');
  assert.equal(h.ledger.read().transactions.find(x => x.ref.id === approved.ref.id).status, 'failed');
  assert.deepEqual(buildLocalLeaderboard(h.store, h.scope).items, []);
});
test('ranking compares exact integer tickets above the safe JavaScript number range', () => {
  const initial = boardInitialization(), low = '9007199254740992', high = '9007199254740993';
  initial.round.limits = { perPurchaseTickets: high, perAccountTickets: high, roundTickets: '18014398509481985' };
  initial.assets.balances.forEach(b => { if (b.assetId === 'test-u') b.amountAtoms = (BigInt(high) * 1000000n).toString(); });
  const h = boardHarness(false, initial); h.buy('a', low); h.buy('b', high, 'bob'); h.model.sync();
  assert.deepEqual(buildLocalLeaderboard(h.store, h.scope).items.map(x => [x.rank, x.accountId, x.ticketCount]), [[1, 'bob', high], [2, 'alice', low]]);
});
test('a corrupted saved projection is rejected instead of being silently repaired or ranked', () => {
  const h = boardHarness(), key = participationReadKey(h.scope), saved = h.store.load(key), changed = structuredClone(saved.value);
  changed.data.entries[0].accountId = 'zero'; h.store.compareAndSwap(key, saved.revision, changed);
  const before = h.store.checkpoints(h.scope);
  assert.throws(() => buildLocalLeaderboard(h.store, h.scope), { code: 'CHECKPOINT_INVALID' });
  assert.deepEqual(h.store.checkpoints(h.scope), before);
});
test('wire rejects wrong scope, round, rule, asset, sums, ordering, duplicate accounts and invalid ranks', () => {
  const h = boardHarness(), valid = buildLocalLeaderboard(h.store, h.scope);
  for (const mutate of [
    x => { x.rule = 'weekly'; }, x => { x.extra = true; },
    x => { x.round.scope.scenarioId = 'other'; }, x => { x.round.round.ref.roundId = 'other'; },
    x => { x.round.round.asset.assetId = 'other'; }, x => { x.round.round.ref.ruleVersion = 'other'; },
    x => { x.items[0].rank = 0; }, x => { x.items[1].rank = 2; }, x => { x.items[2].rank = 2; },
    x => { x.items.reverse(); }, x => { [x.items[0], x.items[1]] = [x.items[1], x.items[0]]; },
    x => { x.items[0].ticketCount = '0'; }, x => { x.items[0].ticketCount = '4'; },
    x => { x.items[1].accountId = 'alice'; }, x => { x.items[0].balanceAtoms = '100'; },
    x => { x.items.pop(); }, x => { x.round.freshness.state = 'behind'; },
  ]) { const raw = structuredClone(valid); mutate(raw); assert.throws(() => parseLocalLeaderboard(raw, h.binding)); }
});
test('wire does not execute getters and copies accepted data into an immutable result', () => {
  const h = boardHarness(), raw = structuredClone(buildLocalLeaderboard(h.store, h.scope));
  const parsed = parseLocalLeaderboard(raw, h.binding); raw.items[0].ticketCount = '999'; assert.equal(parsed.items[0].ticketCount, '3');
  let touched = false; Object.defineProperty(raw.items[0], 'rank', { enumerable: true, get() { touched = true; return 1; } });
  assert.throws(() => parseLocalLeaderboard(raw, h.binding)); assert.equal(touched, false);
});
test('leaderboard client parser bundles for browsers without pulling database or Node dependencies', async () => {
  const { build } = createRequire(import.meta.resolve('tsx/package.json'))('esbuild');
  const result = await build({ entryPoints: ['src/adapters/client/local-leaderboard-wire.ts'], bundle: true, platform: 'browser', write: false, metafile: true, logLevel: 'silent' });
  assert.ok(Object.keys(result.metafile.inputs).every(p => p.startsWith('src/adapters/client/') || p.startsWith('src/modules/foundation/')));
});
