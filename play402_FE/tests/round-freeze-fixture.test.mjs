import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { clone, digest, normalizedConfig, roundConfig, roundHarness, threeBatchRound,
  expectedGenesisDigest, expectedThreeBatchRoster, assertDeepFrozen } from './round-freeze-fixtures.mjs';

const require = createRequire(import.meta.url);
const { MemoryRoundFreezeFixture, RoundFreezeFixtureError } = require('../src/adapters/round-freeze-fixture/index.ts');
const errorCode = code => error => error instanceof RoundFreezeFixtureError && error.name === 'RoundFreezeFixtureError' && error.code === code;

test('RF01: fresh setup is sealed before opening and has independent exact configuration identity', () => {
  const config = roundConfig(); const fixture = new MemoryRoundFreezeFixture(config); const view = fixture.inspect();
  assert.deepEqual(Object.keys(view).sort(), ['schemaVersion', 'executionKind', 'realmId', 'executionProfile', 'configDigest', 'revision', 'participation', 'freeze'].sort());
  assert.equal(view.schemaVersion, 1); assert.equal(view.executionKind, 'simulated-round-freeze-fixture');
  assert.equal(view.executionProfile, 'freeze-only-awaiting-provider'); assert.equal(view.realmId, config.realmId);
  assert.equal(view.configDigest, digest(normalizedConfig(config), 'play402-round-freeze-config-v1:'));
  assert.equal(view.revision, 0); assert.equal(view.participation.revision, 0); assert.equal(view.participation.round.status, 'not-open');
  assert.equal(view.participation.clock.nowMs, 1000); assert.deepEqual(view.participation.entries, []);
  assert.equal(view.freeze, null); assert.deepEqual(fixture.observeFreeze(), { revision: 0, freeze: null });
  for (const initializedAtMs of [1500, 1600]) {
    const invalid = clone(config); invalid.initialization.assets.initializedAtMs = initializedAtMs;
    assert.throws(() => new MemoryRoundFreezeFixture(invalid), errorCode('INVALID_INPUT'));
  }
});

test('RF03: the owned cutoff admits the last timely purchase but not a newly executed late intention', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1999);
  const confirmed = h.buy('last', '2'); assert.equal(confirmed.status, 'confirmed');
  assert.throws(() => h.fixture.freeze(h.freezeCommand()), errorCode('ROUND_NOT_CLOSED'));
  const transaction = h.fixture.applyParticipation(h.submit('late', '3', 'bob')).transaction;
  h.fixture.applyParticipation(h.approve(transaction)); h.advance(2000);
  assert.equal(h.fixture.inspect().participation.round.status, 'closed'); assert.equal(h.fixture.observeFreeze().freeze, null);
  const late = h.fixture.applyParticipation(h.execute(transaction)); assert.equal(late.transaction.receipt.reason, 'ROUND_CLOSED');
  const frozen = h.fixture.freeze(h.freezeCommand()).freeze;
  assert.equal(frozen.evidence.roster.totalTickets, '2'); assert.equal(frozen.evidence.roster.totalAmountAtoms, '2000000');
  assert.equal(frozen.evidence.roster.entries[0].recordedAtMs, 1999);
});

test('RF04: complete owned batches retain literal ticket rights and independently derived freeze identities', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const result = h.fixture.freeze(h.freezeCommand());
  const freeze = result.freeze; const roster = expectedThreeBatchRoster(h.scope);
  const configDigest = digest(normalizedConfig(h.config), 'play402-round-freeze-config-v1:');
  const genesisDigest = expectedGenesisDigest(h.config);
  const ticketSetDigest = digest({ schemaVersion: 1, scope: h.scope, round: h.config.initialization.round,
    asset: h.asset, genesisDigest, roster }, 'play402-closed-ticket-evidence-v1:');
  assert.deepEqual(Object.keys(result).sort(), ['applied', 'freeze']); assert.equal(result.applied, true);
  assert.deepEqual(Object.keys(freeze).sort(), ['schemaVersion', 'executionKind', 'authority', 'realmId', 'configDigest',
    'freezeId', 'createdByCommandId', 'frozenAtMs', 'rootRevision', 'evidence'].sort());
  assert.equal(freeze.authority, 'owned-memory-fixture'); assert.equal(freeze.executionKind, 'simulated-round-freeze');
  assert.equal(freeze.evidence.assurance, 'supplied-checkpoints-only'); assert.deepEqual(freeze.evidence.roster, roster);
  assert.equal(freeze.evidence.genesisDigest, genesisDigest); assert.equal(freeze.evidence.ticketSetDigest, ticketSetDigest);
  assert.equal(freeze.configDigest, configDigest);
  assert.equal(freeze.freezeId, 'mock-freeze-' + digest({ realmId: h.config.realmId, configDigest, ticketSetDigest }, 'play402-round-freeze-fixture-v1:'));
  assert.equal(freeze.rootRevision, 12); assert.equal(h.fixture.inspect().revision, 12); assert.equal(freeze.frozenAtMs, 2000);
  assert.equal(freeze.evidence.source.genesis.revision, 0); assert.equal(freeze.evidence.source.clock.revision, 2);
  assert.equal(freeze.evidence.source.participation.revision, 9); assert.equal(freeze.evidence.source.nowMs, 2000);
  assert.equal(h.fixture.inspect().participation.vault.disposition, 'held-unsettled');
});

test('RF05: later correlations reuse the first freeze and original evidence even with an older clock context', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const oldContext = h.context();
  const original = h.fixture.freeze(h.freezeCommand('original')).freeze; h.advance(2500);
  const before = h.fixture.inspect(); const replay = h.fixture.freeze(h.freezeCommand('another', oldContext));
  assert.deepEqual(replay, { applied: false, freeze: original }); assert.deepEqual(h.fixture.inspect(), before);
  assert.equal(replay.freeze.createdByCommandId, 'original'); assert.equal(replay.freeze.frozenAtMs, 2000);
  assert.throws(() => h.fixture.freeze(h.freezeCommand('future', { ...h.context(), clockRevision: 99 })), errorCode('OPERATION_REJECTED'));
});

test('RF07: interrupted first freeze leaves the coherent authoritative state unchanged', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const command = h.freezeCommand(); const before = h.fixture.inspect();
  h.fixture.failNext({ operation: 'freeze', phase: 'before-operation' });
  assert.throws(() => h.fixture.freeze(command), errorCode('COMMIT_NOT_WRITTEN'));
  assert.deepEqual(h.fixture.inspect(), before); assert.deepEqual(h.fixture.observeFreeze(), { revision: 11, freeze: null });
  assert.equal(h.fixture.freeze(command).applied, true); assert.equal(h.fixture.inspect().revision, 12);
});

test('RF08: acknowledgment loss commits exactly one freeze that must be observed on the same object', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const command = h.freezeCommand();
  h.fixture.failNext({ operation: 'freeze', phase: 'after-commit' });
  assert.throws(() => h.fixture.freeze(command), errorCode('COMMIT_OUTCOME_UNKNOWN'));
  const observed = h.fixture.observeFreeze(); assert.equal(observed.revision, 12); assert.equal(observed.freeze.rootRevision, 12);
  assert.deepEqual(h.fixture.freeze(command), { applied: false, freeze: observed.freeze }); assert.equal(h.fixture.inspect().revision, 12);
});

test('RF06: later non-entitling participation changes the live journal but never replaces original frozen rights', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const original = h.fixture.freeze(h.freezeCommand()).freeze;
  const failed = h.buy('after-freeze', '2', 'bob'); assert.equal(failed.receipt.reason, 'ROUND_CLOSED'); h.advance(2500);
  const view = h.fixture.inspect(); assert.equal(view.participation.revision, 12); assert.equal(view.participation.clock.context.clockRevision, 3);
  assert.equal(view.participation.vault.amountAtoms, '6000000'); assert.deepEqual(view.freeze, original);
  assert.equal(view.freeze.evidence.source.participation.revision, 9); assert.equal(view.freeze.evidence.source.clock.revision, 2);
  assert.deepEqual(h.fixture.freeze(h.freezeCommand('repeat')), { applied: false, freeze: original });
});

test('RF09: an unavailable observation is not absence, and after-commit on a replay is not an unknown mutation', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const command = h.freezeCommand(); const original = h.fixture.freeze(command).freeze;
  h.fixture.failNext({ operation: 'observe-freeze', phase: 'before-operation' });
  assert.throws(() => h.fixture.observeFreeze(), errorCode('OBSERVATION_UNAVAILABLE'));
  assert.deepEqual(h.fixture.observeFreeze(), { revision: 12, freeze: original });
  h.fixture.failNext({ operation: 'freeze', phase: 'after-commit' });
  assert.throws(() => h.fixture.freeze(command), errorCode('OBSERVATION_UNAVAILABLE'));
  assert.deepEqual(h.fixture.observeFreeze(), { revision: 12, freeze: original });
});

test('RF02: only changed checkpoints increment the root and existing command replay never adds tickets', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const open = h.clockCommand(1500);
  const opened = h.fixture.advanceClock(open); assert.equal(h.fixture.inspect().revision, 1);
  assert.deepEqual(h.fixture.advanceClock(open), opened); assert.equal(h.fixture.inspect().revision, 1);
  const submit = h.submit('single'); const pending = h.fixture.applyParticipation(submit);
  assert.equal(pending.applied, true); assert.equal(pending.transaction.status, 'awaiting-confirmation');
  assert.equal(h.fixture.inspect().revision, 2); assert.equal(h.fixture.applyParticipation(submit).applied, false);
  const approve = h.approve(pending.transaction); h.fixture.applyParticipation(approve);
  assert.equal(h.fixture.inspect().revision, 3); assert.equal(h.fixture.applyParticipation(approve).applied, false);
  const execute = h.execute(pending.transaction); const completed = h.fixture.applyParticipation(execute);
  assert.equal(h.fixture.inspect().revision, 4); assert.equal(completed.transaction.status, 'confirmed');
  h.advance(2000); const before = h.fixture.inspect();
  assert.deepEqual(h.fixture.applyParticipation(execute), { applied: false, transaction: completed.transaction });
  assert.deepEqual(h.fixture.inspect(), before); assert.equal(before.participation.round.totalTickets, '2');
});

test('RF02: pending, rejected, failed pre-open and approved-only intentions acquire no rights', () => {
  const h = roundHarness(MemoryRoundFreezeFixture);
  const early = h.buy('early', '2'); assert.equal(early.receipt.reason, 'ROUND_NOT_OPEN'); h.advance(1500);
  h.fixture.applyParticipation(h.submit('pending'));
  const rejected = h.fixture.applyParticipation(h.submit('rejected')).transaction;
  h.fixture.applyParticipation({ type: 'decide', context: h.context(), commandId: 'reject-one', actor: rejected.actor,
    transaction: rejected.ref, decision: 'reject' });
  const approved = h.fixture.applyParticipation(h.submit('approved')).transaction;
  h.fixture.applyParticipation(h.approve(approved)); h.advance(2000);
  const view = h.fixture.inspect();
  assert.deepEqual(view.participation.transactions.map(transaction => transaction.status), ['failed', 'awaiting-confirmation', 'rejected', 'approved']);
  assert.deepEqual(h.fixture.freeze(h.freezeCommand()).freeze.evidence.roster,
    { unitPriceAtoms: '1000000', totalTickets: '0', totalAmountAtoms: '0', entries: [] });
});

test('RF07: a before-assignment participation interruption cannot partially acquire rights or change balances', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1500);
  const pending = h.fixture.applyParticipation(h.submit()).transaction; h.fixture.applyParticipation(h.approve(pending));
  const command = h.execute(pending); const before = h.fixture.inspect();
  h.fixture.failNext({ operation: 'participation', phase: 'before-operation' });
  assert.throws(() => h.fixture.applyParticipation(command), errorCode('COMMIT_NOT_WRITTEN'));
  assert.deepEqual(h.fixture.inspect(), before);
  const result = h.fixture.applyParticipation(command); assert.equal(result.transaction.status, 'confirmed');
  const after = h.fixture.inspect(); assert.equal(after.revision, before.revision + 1);
  assert.equal(after.participation.vault.amountAtoms, '2000000'); assert.equal(after.participation.entries.length, 1);
});

test('RF07: an interrupted cutoff advance cannot change the owned clock or close participation', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1500); h.buy();
  const command = h.clockCommand(2000); const before = h.fixture.inspect();
  h.fixture.failNext({ operation: 'advance-clock', phase: 'before-operation' });
  assert.throws(() => h.fixture.advanceClock(command), errorCode('COMMIT_NOT_WRITTEN'));
  assert.deepEqual(h.fixture.inspect(), before); assert.equal(h.fixture.inspect().participation.round.status, 'open');
  h.fixture.advanceClock(command); assert.equal(h.fixture.inspect().participation.round.status, 'closed');
  assert.equal(h.fixture.observeFreeze().freeze, null);
});

test('RF08: lost purchase acknowledgment is independently observable and cannot execute the purchase twice', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1500);
  const pending = h.fixture.applyParticipation(h.submit()).transaction; h.fixture.applyParticipation(h.approve(pending));
  const command = h.execute(pending); const before = h.fixture.inspect();
  h.fixture.failNext({ operation: 'participation', phase: 'after-commit' });
  assert.throws(() => h.fixture.applyParticipation(command), errorCode('COMMIT_OUTCOME_UNKNOWN'));
  const observed = h.fixture.inspect(); assert.equal(observed.revision, before.revision + 1);
  assert.equal(observed.participation.transactions[0].status, 'confirmed'); assert.equal(observed.participation.round.totalTickets, '2');
  assert.equal(h.fixture.applyParticipation(command).applied, false); assert.deepEqual(h.fixture.inspect(), observed);
});

test('RF08: lost clock acknowledgment preserves one complete advance and exact replay leaves the root unchanged', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const command = h.clockCommand(2000);
  h.fixture.failNext({ operation: 'advance-clock', phase: 'after-commit' });
  assert.throws(() => h.fixture.advanceClock(command), errorCode('COMMIT_OUTCOME_UNKNOWN'));
  const observed = h.fixture.inspect(); assert.equal(observed.revision, 1);
  assert.equal(observed.participation.clock.nowMs, 2000); assert.equal(observed.participation.clock.context.clockRevision, 1);
  assert.deepEqual(h.fixture.advanceClock(command), observed.participation.clock); assert.deepEqual(h.fixture.inspect(), observed);
});

test('RF09: exact clock and participation replays cannot report an unknown commit when no root changed', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const clock = h.clockCommand(1500); h.fixture.advanceClock(clock);
  const submit = h.submit(); h.fixture.applyParticipation(submit); const before = h.fixture.inspect();
  for (const [operation, run] of [['advance-clock', () => h.fixture.advanceClock(clock)], ['participation', () => h.fixture.applyParticipation(submit)]]) {
    h.fixture.failNext({ operation, phase: 'after-commit' });
    assert.throws(run, errorCode('OBSERVATION_UNAVAILABLE')); assert.deepEqual(h.fixture.inspect(), before); run();
    assert.deepEqual(h.fixture.inspect(), before);
  }
});

test('RF09: failed inspection neither mutates state nor consumes another operation fault', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const before = h.fixture.inspect();
  h.fixture.failNext({ operation: 'inspect', phase: 'before-operation' });
  assert.deepEqual(h.fixture.observeFreeze(), { revision: 0, freeze: null });
  assert.throws(() => h.fixture.inspect(), errorCode('OBSERVATION_UNAVAILABLE'));
  assert.deepEqual(h.fixture.inspect(), before);
});

test('RF11: parsed commands with stale or future owned context reject before changing state', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const oldContext = h.context(); h.advance(2000); const before = h.fixture.inspect();
  for (const inputContext of [oldContext, { ...h.context(), clockRevision: 99 }]) {
    assert.throws(() => h.fixture.applyParticipation(h.submit('new', '2', 'alice', inputContext)), errorCode('OPERATION_REJECTED'));
    assert.throws(() => h.fixture.advanceClock(h.clockCommand(2500, 'new-clock', inputContext)), errorCode('OPERATION_REJECTED'));
    assert.throws(() => h.fixture.freeze(h.freezeCommand('new-freeze', inputContext)), errorCode('OPERATION_REJECTED'));
  }
  assert.deepEqual(h.fixture.inspect(), before);
});

test('RF11: other valid scopes cannot act on this private authority', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(2000);
  const otherConfig = roundConfig(); otherConfig.scope.scenarioId = 'other-scene';
  const other = roundHarness(MemoryRoundFreezeFixture, otherConfig); other.advance(2000); const before = h.fixture.inspect();
  assert.throws(() => h.fixture.applyParticipation(other.submit()), errorCode('OPERATION_REJECTED'));
  assert.throws(() => h.fixture.advanceClock(other.clockCommand(2500)), errorCode('OPERATION_REJECTED'));
  assert.throws(() => h.fixture.freeze(other.freezeCommand()), errorCode('OPERATION_REJECTED'));
  assert.deepEqual(h.fixture.inspect(), before);
});

test('RF11: transition, exact approval, configured asset and idempotency failures remain atomic rejections', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1500); const submit = h.submit();
  const pending = h.fixture.applyParticipation(submit).transaction; const before = h.fixture.inspect();
  assert.throws(() => h.fixture.applyParticipation(h.execute(pending)), errorCode('OPERATION_REJECTED'));
  assert.throws(() => h.fixture.applyParticipation({ ...h.approve(pending), amountAtoms: '1' }), errorCode('OPERATION_REJECTED'));
  assert.throws(() => h.fixture.applyParticipation({ ...submit, ticketCount: '3' }), errorCode('OPERATION_REJECTED'));
  const wrongAsset = h.submit('wrong-asset'); wrongAsset.asset = { ...wrongAsset.asset, decimals: 18 };
  assert.throws(() => h.fixture.applyParticipation(wrongAsset), errorCode('OPERATION_REJECTED'));
  assert.deepEqual(h.fixture.inspect(), before);
});

test('RF11: malformed command formats are invalid input rather than owned transition failures', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const before = h.fixture.inspect();
  for (const input of [null, {}, { ...h.submit(), ticketCount: '01' }, { ...h.submit(), ticketCount: 2 }, { ...h.submit(), extra: true }]) {
    assert.throws(() => h.fixture.applyParticipation(input), errorCode('INVALID_INPUT'));
  }
  for (const input of [null, {}, { ...h.clockCommand(1500), toTimeMs: 1.5 }, { ...h.clockCommand(1500), extra: true }]) {
    assert.throws(() => h.fixture.advanceClock(input), errorCode('INVALID_INPUT'));
  }
  for (const input of [null, {}, { commandId: '', context: h.context() }, { ...h.freezeCommand(), ticketNumber: '1' }]) {
    assert.throws(() => h.fixture.freeze(input), errorCode('INVALID_INPUT'));
  }
  assert.deepEqual(h.fixture.inspect(), before);
});

test('RF13: semantic rejection and unrelated observations preserve a targeted pending freeze fault', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const earlyCommand = h.freezeCommand();
  h.fixture.failNext({ operation: 'freeze', phase: 'before-operation' });
  assert.throws(() => h.fixture.freeze(earlyCommand), errorCode('ROUND_NOT_CLOSED'));
  assert.throws(() => h.fixture.failNext({ operation: 'inspect', phase: 'before-operation' }), errorCode('INVALID_INPUT'));
  assert.equal(h.fixture.inspect().freeze, null); assert.equal(h.fixture.observeFreeze().freeze, null); h.advance(2000);
  assert.throws(() => h.fixture.freeze(h.freezeCommand()), errorCode('COMMIT_NOT_WRITTEN'));
  assert.equal(h.fixture.observeFreeze().freeze, null); assert.equal(h.fixture.freeze(h.freezeCommand()).applied, true);
});

test('RF14: empty and single-wallet frozen evidence creates no draw, payout or special-round action', () => {
  for (const counts of [[], ['2', '3']]) {
    const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1500);
    counts.forEach((count, index) => h.buy(`single-${index}`, count)); h.advance(2000);
    const freeze = h.fixture.freeze(h.freezeCommand()).freeze; const view = h.fixture.inspect();
    assert.equal(freeze.evidence.roster.totalTickets, counts.length ? '5' : '0');
    assert.equal(freeze.evidence.roster.entries.length, counts.length);
    assert.deepEqual(freeze.evidence.roster.entries.map(entry => entry.accountId), counts.map(() => 'alice'));
    assert.equal(view.participation.vault.disposition, 'held-unsettled');
    assert.doesNotMatch(JSON.stringify(view), /"(?:winner|settled|randomness-requested|requestIntent|paymentSuccess)"/);
  }
});

test('RF14: ticket integers above the safe-number limit remain exact without ticket expansion', () => {
  const config = roundConfig(); const count = '9007199254740993';
  config.initialization.assets.balances[0].amountAtoms = '9007199254740993000000';
  config.initialization.round.limits = { perPurchaseTickets: count, perAccountTickets: count, roundTickets: count };
  const h = roundHarness(MemoryRoundFreezeFixture, config); h.advance(1500); h.buy('huge', count); h.advance(2000);
  const roster = h.fixture.freeze(h.freezeCommand()).freeze.evidence.roster;
  assert.equal(roster.totalTickets, count); assert.equal(roster.totalAmountAtoms, '9007199254740993000000');
  assert.equal(roster.entries.length, 1); assert.equal(roster.entries[0].firstTicket, '1'); assert.equal(roster.entries[0].lastTicket, count);
});

test('RF14: zero, eighteen and maximum configured decimal precision preserve one exact U per ticket', () => {
  for (const decimals of [0, 18, 255]) {
    const config = roundConfig(); config.initialization.assets.assets[0].decimals = decimals;
    const unit = 10n ** BigInt(decimals); const amount = (3n * unit).toString();
    config.initialization.assets.balances[0].amountAtoms = amount;
    const h = roundHarness(MemoryRoundFreezeFixture, config); h.advance(1500); h.buy('precision', '3'); h.advance(2000);
    const roster = h.fixture.freeze(h.freezeCommand()).freeze.evidence.roster;
    assert.equal(roster.unitPriceAtoms, unit.toString()); assert.equal(roster.totalAmountAtoms, amount);
    assert.equal(roster.totalTickets, '3'); assert.equal(roster.entries[0].lastTicket, '3');
  }
});

test('RF16: identical constructor input starts a separate experiment and exposes no upgrade or request methods', () => {
  const config = roundConfig(); const h = roundHarness(MemoryRoundFreezeFixture, config);
  h.advance(2000); h.fixture.freeze(h.freezeCommand()); const second = new MemoryRoundFreezeFixture(config);
  assert.equal(second.inspect().configDigest, h.fixture.inspect().configDigest);
  assert.equal(second.inspect().revision, 0); assert.equal(second.inspect().participation.clock.nowMs, 1000);
  assert.equal(second.observeFreeze().freeze, null);
  assert.deepEqual(Object.getOwnPropertyNames(MemoryRoundFreezeFixture.prototype).sort(),
    ['constructor', 'inspect', 'applyParticipation', 'advanceClock', 'freeze', 'observeFreeze', 'failNext'].sort());
  for (const executionProfile of ['preset-ticket', 'random-result', 'normal-round', '']) {
    assert.throws(() => new MemoryRoundFreezeFixture({ ...roundConfig(), executionProfile }), errorCode('INVALID_INPUT'));
  }
});

test('RF12: admitted constructor data, commands and all published observations are deeply detached', () => {
  const config = roundConfig(); const beforeConfig = clone(config); const h = roundHarness(MemoryRoundFreezeFixture, config);
  const originalDigest = h.fixture.inspect().configDigest;
  config.initialization.round.closesAtMs = 9999; config.initialization.assets.balances[0].amountAtoms = '0';
  config.executionProfile = 'changed'; assert.equal(h.fixture.inspect().configDigest, originalDigest);
  h.advance(1500); const command = clone(h.submit()); const originalCommand = clone(command);
  const pending = h.fixture.applyParticipation(command); assert.deepEqual(command, originalCommand);
  command.ticketCount = '99'; command.context.clockRevision = 99;
  assert.equal(h.fixture.inspect().participation.transactions[0].ticketCount, '2');
  h.fixture.applyParticipation(h.approve(pending.transaction)); h.fixture.applyParticipation(h.execute(pending.transaction)); h.advance(2000);
  const result = h.fixture.freeze(h.freezeCommand()); const observed = h.fixture.observeFreeze(); const inspected = h.fixture.inspect();
  for (const value of [pending, result, observed, inspected]) assertDeepFrozen(assert, value);
  assert.equal(result.freeze.evidence.round.closesAtMs, beforeConfig.initialization.round.closesAtMs);
  assert.throws(() => inspected.freeze.evidence.roster.entries.push({}), TypeError);
  assert.equal(h.fixture.inspect().participation.round.totalTickets, '2');
});

test('RF05: separately scheduled calls in one JavaScript event loop commit only one freeze', async () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const context = h.context();
  const responses = await Promise.all(['first', 'second', 'third'].map(commandId => Promise.resolve().then(
    () => h.fixture.freeze({ commandId, context }))));
  assert.deepEqual(responses.map(response => response.applied), [true, false, false]);
  assert.deepEqual(responses[1].freeze, responses[0].freeze); assert.deepEqual(responses[2].freeze, responses[0].freeze);
  assert.equal(h.fixture.inspect().revision, 12);
});

test('RF03/RF05: serialized purchase and cutoff order controls rights without a trigger-time override', async () => {
  for (const executeFirst of [true, false]) {
    const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1999);
    const pending = h.fixture.applyParticipation(h.submit()).transaction; h.fixture.applyParticipation(h.approve(pending));
    let result;
    const execute = () => { result = h.fixture.applyParticipation(h.execute(pending)); };
    const cutoff = () => h.advance(2000);
    await Promise.all((executeFirst ? [execute, cutoff] : [cutoff, execute]).map(work => Promise.resolve().then(work)));
    const roster = h.fixture.freeze(h.freezeCommand()).freeze.evidence.roster;
    assert.equal(result.transaction.status, executeFirst ? 'confirmed' : 'failed');
    assert.equal(roster.totalTickets, executeFirst ? '2' : '0');
    if (!executeFirst) assert.equal(result.transaction.receipt.reason, 'ROUND_CLOSED');
  }
});

test('RF12: input reflection advances cutoff before a purchase reads the authoritative root', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); h.advance(1999);
  const pending = h.fixture.applyParticipation(h.submit()).transaction; h.fixture.applyParticipation(h.approve(pending));
  const before = h.fixture.inspect(); const command = h.execute(pending); let entered = false;
  const input = new Proxy(command, {
    getPrototypeOf(target) {
      if (!entered) { entered = true; h.advance(2000); }
      return Reflect.getPrototypeOf(target);
    },
  });
  assert.throws(() => h.fixture.applyParticipation(input), errorCode('OPERATION_REJECTED'));
  const after = h.fixture.inspect(); assert.equal(entered, true);
  assert.equal(after.revision, before.revision + 1); assert.equal(after.participation.clock.nowMs, 2000);
  assert.equal(after.participation.clock.context.clockRevision, before.participation.clock.context.clockRevision + 1);
  assert.equal(after.participation.revision, before.participation.revision);
  assert.deepEqual(after.participation.transactions, before.participation.transactions);
  assert.deepEqual(after.participation.balances, before.participation.balances);
  assert.deepEqual(after.participation.vault, before.participation.vault);
  assert.deepEqual(after.participation.entries, []); assert.equal(after.participation.round.totalTickets, '0');
});

test('RF12: a nested first freeze during input capture makes the outer command an exact replay', () => {
  const h = threeBatchRound(MemoryRoundFreezeFixture); const before = h.fixture.inspect();
  const command = h.freezeCommand('outer-freeze'); let entered = false; let inner;
  const input = new Proxy(command, {
    getPrototypeOf(target) {
      if (!entered) { entered = true; inner = h.fixture.freeze(h.freezeCommand('inner-freeze')); }
      return Reflect.getPrototypeOf(target);
    },
  });
  const outer = h.fixture.freeze(input); assert.equal(entered, true); assert.equal(inner.applied, true);
  assert.deepEqual(outer, { applied: false, freeze: inner.freeze });
  assert.equal(outer.freeze.createdByCommandId, 'inner-freeze');
  assert.equal(outer.freeze.rootRevision, before.revision + 1);
  assert.deepEqual(h.fixture.observeFreeze(), { revision: before.revision + 1, freeze: inner.freeze });
  assert.equal(h.fixture.inspect().revision, before.revision + 1);
});

test('RF12/RF13: a nested fault setup during input capture survives the outer duplicate rejection', () => {
  const h = roundHarness(MemoryRoundFreezeFixture); const before = h.fixture.inspect(); let entered = false;
  const fault = { operation: 'inspect', phase: 'before-operation' };
  const input = new Proxy(fault, {
    getPrototypeOf(target) {
      if (!entered) { entered = true; h.fixture.failNext(fault); }
      return Reflect.getPrototypeOf(target);
    },
  });
  assert.throws(() => h.fixture.failNext(input), errorCode('INVALID_INPUT')); assert.equal(entered, true);
  assert.deepEqual(h.fixture.observeFreeze(), { revision: 0, freeze: null });
  assert.throws(() => h.fixture.inspect(), errorCode('OBSERVATION_UNAVAILABLE'));
  assert.deepEqual(h.fixture.inspect(), before);
});
