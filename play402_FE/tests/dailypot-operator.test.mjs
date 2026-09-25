import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BUCKETS, OPERATOR_ABI, OperatorError, ROUND_STATUS, decideNextAction, renderAction,
} from '../src/adapters/dailypot-operator/index.ts';

const NOW = 1_800_000_000;

const read = (over = {}) => ({
  chainTime: NOW,
  rounds: [],
  payable: { community: '0', channel: '0', protocol: '0' },
  sweepable: '0',
  protocolId: 1,
  asset: '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0',
  ...over,
});

const round = (roundId, status, over = {}) => ({
  roundId, status, endsAt: NOW - 1, beaconFulfilled: false, ...over,
});

test('OP01 the decision is pure: the same read gives the same action, every time', () => {
  const input = read({ rounds: [round(3, 'frozen', { beaconFulfilled: true }), round(1, 'open')] });
  const first = decideNextAction(input);
  const second = decideNextAction(input);
  const third = decideNextAction(structuredClone(input));
  assert.deepEqual(first, second);
  assert.deepEqual(first, third);
  // And it did not touch what it was given.
  assert.equal(input.rounds[0].roundId, 3, 'the read is not reordered in place');
});

test('OP02 exactly one action per call, never two and never a loop', () => {
  // Everything at once: a settleable round, a freezable round, three unpaid buckets and a sweep.
  const input = read({
    rounds: [round(1, 'open'), round(2, 'frozen', { beaconFulfilled: true })],
    payable: { community: '10', channel: '20', protocol: '30' },
    sweepable: '40',
  });
  const action = decideNextAction(input);
  assert.equal(action.kind, 'settle', 'one thing');
  assert.equal(Object.keys(action).filter(k => k !== 'why').length, 2, 'one action, not a list');
});

test('OP03 the order is settle, then freeze, then pay, then sweep', () => {
  const everything = {
    rounds: [round(1, 'open'), round(2, 'frozen', { beaconFulfilled: true })],
    payable: { community: '10', channel: '20', protocol: '30' },
    sweepable: '40',
  };
  assert.equal(decideNextAction(read(everything)).kind, 'settle');

  assert.equal(decideNextAction(read({ ...everything, rounds: [round(1, 'open')] })).kind, 'freeze',
    'with nothing to settle, the closed window is next');

  assert.equal(decideNextAction(read({ ...everything, rounds: [] })).kind, 'payShare',
    'with no round needing anything, the unpaid share is next');

  const swept = decideNextAction(read({ rounds: [], sweepable: '40' }));
  assert.equal(swept.kind, 'sweep', 'and the sweep is last');
  assert.equal(swept.amount, '40');
  assert.equal(swept.protocolId, 1);
});

test('OP04 oldest first, so a backlog clears its tail', () => {
  const settleable = decideNextAction(read({
    rounds: [round(9, 'frozen', { beaconFulfilled: true }), round(4, 'frozen', { beaconFulfilled: true })],
  }));
  assert.equal(settleable.roundId, 4, 'the older settle goes first');

  const freezable = decideNextAction(read({ rounds: [round(8, 'open'), round(5, 'open')] }));
  assert.equal(freezable.roundId, 5, 'and the older freeze');

  // Buckets go in the contract's own order, not alphabetically.
  const paid = decideNextAction(read({ payable: { community: '0', channel: '7', protocol: '9' } }));
  assert.equal(paid.bucket, 'channel', 'the first bucket with something in it, in the contract order');
});

test('OP05 an unfulfilled beacon is a reason to wait, not a settle that would revert', () => {
  const action = decideNextAction(read({ rounds: [round(2, 'frozen', { beaconFulfilled: false })] }));
  assert.equal(action.kind, 'none');
  assert.match(action.why, /waiting for the beacon of round 2/);
});

test('OP06 a round still open is left alone, and the wait is said in seconds', () => {
  const action = decideNextAction(read({ rounds: [round(1, 'open', { endsAt: NOW + 600 })] }));
  assert.equal(action.kind, 'none');
  assert.match(action.why, /round 1 is still open for 600s/);

  // Exactly at the end is closed, not open: the contract's own boundary.
  assert.equal(decideNextAction(read({ rounds: [round(1, 'open', { endsAt: NOW })] })).kind, 'freeze');
  assert.equal(decideNextAction(read({ rounds: [round(1, 'open', { endsAt: NOW + 1 })] })).kind, 'none');
});

test('OP07 a finished round needs nothing, whatever kind of finished it is', () => {
  for (const status of ['settled', 'unmappable', 'empty']) {
    const action = decideNextAction(read({ rounds: [round(1, status)] }));
    assert.equal(action.kind, 'none', `${status} needs nothing`);
    assert.match(action.why, /nothing left to pay or sweep/);
  }
});

test('OP08 a status the decision does not know stops the runner with the status named', () => {
  assert.throws(
    () => decideNextAction(read({ rounds: [round(1, 'cancelled')] })),
    e => e instanceof OperatorError && e.code === 'UNKNOWN_STATUS' && /round 1 is "cancelled"/.test(e.detail),
  );
  // And the statuses it does know are exactly the contract's.
  assert.deepEqual([...ROUND_STATUS], ['open', 'frozen', 'settled', 'unmappable', 'empty']);
});

test('OP09 deciding again after an action landed gives a different action or none', () => {
  // A scheduler retries and a machine restarts mid-transaction. The test is not that a double-fire cannot
  // happen; it is that the second decision, taken from a fresh read, is not the same one.
  let state = read({
    rounds: [round(1, 'open'), round(2, 'frozen', { beaconFulfilled: true })],
    payable: { community: '10', channel: '0', protocol: '0' },
    sweepable: '5',
  });
  const seen = [];
  for (let step = 0; step < 5; step++) {
    const action = decideNextAction(state);
    seen.push(action.kind === 'none' ? 'none' : `${action.kind}:${action.roundId ?? action.bucket ?? action.asset}`);
    if (action.kind === 'none') break;
    // Apply it the way the chain would.
    state = apply(state, action);
  }
  assert.deepEqual(seen, ['settle:2', 'freeze:1', 'payShare:community', 'sweep:0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0', 'none'],
    'each step is a different one, and the cycle drains');
  assert.equal(new Set(seen).size, seen.length, 'no action is ever decided twice');
});

function apply(state, action) {
  const next = structuredClone(state);
  if (action.kind === 'settle') next.rounds = next.rounds.map(r => (r.roundId === action.roundId ? { ...r, status: 'settled' } : r));
  if (action.kind === 'freeze') next.rounds = next.rounds.map(r => (r.roundId === action.roundId ? { ...r, status: 'frozen', beaconFulfilled: false } : r));
  if (action.kind === 'payShare') next.payable = { ...next.payable, [action.bucket]: '0' };
  if (action.kind === 'sweep') next.sweepable = '0';
  // A freeze leaves a round waiting for its beacon, which is a reason to stop, not an error.
  return next;
}

test('OP10 the runner may sign exactly four things, and none of them is a claim', () => {
  assert.equal(OPERATOR_ABI.length, 4);
  assert.deepEqual([...OPERATOR_ABI], [
    'function freeze(uint256 roundId)',
    'function settle(uint256 roundId)',
    'function payShare(uint8 bucket)',
    'function sweep(uint256 protocolId, address asset) returns (uint256, uint64)',
  ]);
  const joined = OPERATOR_ABI.join('\n');
  for (const forbidden of ['claimJackpot', 'transfer', 'approve', 'grantRole', 'rescue', 'setQualified', 'buy']) {
    assert.equal(joined.includes(forbidden), false, `the runner cannot sign ${forbidden}`);
  }
  // All four are functions anybody may call on a public chain, so the key buys gas and not authority.
  assert.equal(joined.includes('onlyRole'), false);
});

test('OP11 the clock is the chain’s, not the machine’s', () => {
  const source = readSource();
  assert.equal(/Date\.now\(\)/.test(source), false, 'the decision never reads the machine clock');
  assert.match(source, /chainTime/, 'it is given the chain’s time and uses that');
  // And a read with no chain time is refused rather than defaulted.
  assert.throws(() => decideNextAction(read({ chainTime: 0 })), e => e instanceof OperatorError && e.code === 'INVALID_READ');
});

test('OP12 a malformed read is refused with what was wrong, not defaulted', () => {
  const bad = (over, fragment) => assert.throws(
    () => decideNextAction(read(over)),
    e => e instanceof OperatorError && e.code === 'INVALID_READ' && new RegExp(fragment).test(e.detail),
    fragment,
  );
  bad({ rounds: [round(0, 'open')] }, 'not a positive whole number');
  bad({ rounds: [round(1, 'open', { endsAt: 0 })] }, 'has no end time');
  bad({ payable: { community: 'lots', channel: '0', protocol: '0' } }, 'community bucket');
  bad({ sweepable: '-1' }, 'sweepable');
  bad({ rounds: 'none' }, 'not a list');
  assert.throws(() => decideNextAction(null), e => e instanceof OperatorError);
  assert.deepEqual([...BUCKETS], ['community', 'channel', 'protocol']);
});

test('OP13 every action renders one line a person can read at 3am', () => {
  const lines = [
    renderAction(decideNextAction(read({ rounds: [round(2, 'frozen', { beaconFulfilled: true })] }))),
    renderAction(decideNextAction(read({ rounds: [round(1, 'open')] }))),
    renderAction(decideNextAction(read({ payable: { community: '5', channel: '0', protocol: '0' } }))),
    renderAction(decideNextAction(read({ sweepable: '9' }))),
    renderAction(decideNextAction(read())),
  ];
  assert.match(lines[0], /^settle round 2 - the beacon has arrived/);
  assert.match(lines[1], /^freeze round 1 - the buying window has closed/);
  assert.match(lines[2], /^pay the community share of 5 -/);
  assert.match(lines[3], /^sweep 9 for protocol 1 -/);
  assert.match(lines[4], /^nothing to do - /);
  for (const line of lines) {
    assert.equal(line.includes('\n'), false, 'one line');
    assert.ok(line.includes(' - '), 'and it always says why');
  }
});

function readSource() {
  return readFileSync(new URL('../src/adapters/dailypot-operator/index.ts', import.meta.url), 'utf8');
}
