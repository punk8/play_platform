import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { splitRoundCash, CashSplitError } from '../src/adapters/cash-split/index.ts';

const RULES = 'playpot-v1.3-20260909';
const vectors = JSON.parse(await readFile(new URL('./playpot-v13-vectors.json', import.meta.url), 'utf8'));
const STABLE_UNIT = 10n ** 6n;

const input = (participationAtoms, sponsorshipAtoms = '0') =>
  ({ participationAtoms, sponsorshipAtoms, rulesVersion: RULES });

function expectError(operation, code = 'INVALID_CASH_SPLIT_INPUT') {
  assert.throws(operation, error => {
    assert.ok(error instanceof CashSplitError);
    assert.equal(error.name, 'CashSplitError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected field: ${String(key)}`);
    }
    return true;
  });
}

test('CS01 the document example splits 1000 U into 650 / 150 / 50 / 150', () => {
  const result = splitRoundCash(input(String(1000n * STABLE_UNIT)));
  assert.equal(result.jackpotBaseAtoms, String(650n * STABLE_UNIT));
  assert.equal(result.communityAtoms, String(150n * STABLE_UNIT));
  assert.equal(result.channelAtoms, String(50n * STABLE_UNIT));
  assert.equal(result.protocolAtoms, String(150n * STABLE_UNIT));
  assert.equal(result.jackpotTotalAtoms, result.jackpotBaseAtoms);
});

test('CS02 the four shares always sum to exactly the participation amount', () => {
  for (let amount = 0n; amount <= 5000n; amount++) {
    const r = splitRoundCash(input(String(amount)));
    const sum = BigInt(r.jackpotBaseAtoms) + BigInt(r.communityAtoms) + BigInt(r.channelAtoms) + BigInt(r.protocolAtoms);
    assert.equal(sum, amount, `Shares must sum to ${amount}`);
  }
  for (const amount of ['0', '1', '9999', '10000', '10001', '123456789', '99999999999999999999999999']) {
    const r = splitRoundCash(input(amount));
    const sum = BigInt(r.jackpotBaseAtoms) + BigInt(r.communityAtoms) + BigInt(r.channelAtoms) + BigInt(r.protocolAtoms);
    assert.equal(sum, BigInt(amount));
  }
});

test('CS03 rounding dust lands on the protocol share only', () => {
  // With G below 10000 atoms every basis-point share truncates; protocol absorbs all of it.
  for (const amount of [1n, 2n, 3n, 7n, 9999n]) {
    const r = splitRoundCash(input(String(amount)));
    assert.equal(BigInt(r.jackpotBaseAtoms), (amount * 6500n) / 10000n);
    assert.equal(BigInt(r.communityAtoms), (amount * 1500n) / 10000n);
    assert.equal(BigInt(r.channelAtoms), (amount * 500n) / 10000n);
    const floors = (amount * 6500n) / 10000n + (amount * 1500n) / 10000n + (amount * 500n) / 10000n;
    assert.equal(BigInt(r.protocolAtoms), amount - floors);
  }
  // 1 atom is the largest amount where every proportional share truncates to zero.
  const single = splitRoundCash(input('1'));
  assert.deepEqual(
    [single.jackpotBaseAtoms, single.communityAtoms, single.channelAtoms, single.protocolAtoms],
    ['0', '0', '0', '1'],
  );
  // At 3 atoms the jackpot already earns one; the other two still truncate away.
  const three = splitRoundCash(input('3'));
  assert.deepEqual(
    [three.jackpotBaseAtoms, three.communityAtoms, three.channelAtoms, three.protocolAtoms],
    ['1', '0', '0', '2'],
  );
});

test('CS04 sponsorship is added whole to the jackpot and changes nothing else', () => {
  const base = splitRoundCash(input(String(1000n * STABLE_UNIT)));
  const withSponsor = splitRoundCash(input(String(1000n * STABLE_UNIT), String(250n * STABLE_UNIT)));
  assert.equal(withSponsor.jackpotBaseAtoms, base.jackpotBaseAtoms);
  assert.equal(withSponsor.communityAtoms, base.communityAtoms);
  assert.equal(withSponsor.channelAtoms, base.channelAtoms);
  assert.equal(withSponsor.protocolAtoms, base.protocolAtoms);
  assert.equal(
    BigInt(withSponsor.jackpotTotalAtoms),
    BigInt(base.jackpotBaseAtoms) + 250n * STABLE_UNIT,
    'Sponsorship rides on top of the jackpot without being split',
  );
});

test('CS05 an empty round still carries its sponsorship', () => {
  const r = splitRoundCash(input('0', String(500n * STABLE_UNIT)));
  assert.deepEqual(
    [r.jackpotBaseAtoms, r.communityAtoms, r.channelAtoms, r.protocolAtoms],
    ['0', '0', '0', '0'],
  );
  assert.equal(r.jackpotTotalAtoms, String(500n * STABLE_UNIT));
});

test('CS06 amounts beyond Number.MAX_SAFE_INTEGER stay exact', () => {
  const amount = 9007199254740993n * STABLE_UNIT;
  const r = splitRoundCash(input(String(amount)));
  assert.equal(BigInt(r.jackpotBaseAtoms), (amount * 6500n) / 10000n);
  const sum = BigInt(r.jackpotBaseAtoms) + BigInt(r.communityAtoms) + BigInt(r.channelAtoms) + BigInt(r.protocolAtoms);
  assert.equal(sum, amount);
});

test('CS07 every independent cash vector matches field by field', () => {
  const cases = vectors.cases.filter(c => c.kind === 'cash');
  assert.ok(cases.length >= 9, 'Expected the cash vectors to be present');
  for (const c of cases) {
    const r = splitRoundCash(input(c.input.participationAtoms, c.input.sponsorshipAtoms));
    for (const key of ['jackpotBaseAtoms', 'jackpotTotalAtoms', 'communityAtoms', 'channelAtoms', 'protocolAtoms']) {
      assert.equal(r[key], c.expected[key], `${c.id} ${key}`);
    }
  }
});

test('CS08 the output shape is exact, frozen and detached', () => {
  const r = splitRoundCash(input('1000000'));
  assert.deepEqual(Object.keys(r).sort(), [
    'channelAtoms', 'communityAtoms', 'executionKind', 'jackpotBaseAtoms', 'jackpotTotalAtoms',
    'participationAtoms', 'protocolAtoms', 'rulesVersion', 'schemaVersion', 'sponsorshipAtoms',
  ]);
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.rulesVersion, RULES);
  assert.equal(r.executionKind, 'simulated-cash-split');
  assert.ok(Object.isFrozen(r));
  assert.throws(() => { r.protocolAtoms = '1'; }, TypeError);
  const again = splitRoundCash(input('1000000'));
  assert.deepEqual(again, r);
  assert.notEqual(again, r);
});

test('CS09 malformed input is rejected without echoing it', () => {
  expectError(() => splitRoundCash(null));
  expectError(() => splitRoundCash([]));
  expectError(() => splitRoundCash('1000'));
  expectError(() => splitRoundCash({ participationAtoms: '1', sponsorshipAtoms: '0' }));
  expectError(() => splitRoundCash({ ...input('1'), extra: '1' }));
  for (const bad of ['', '01', '+1', '-1', ' 1', '1 ', '1.0', '1e3', '0x10', 1, 1n, null, true]) {
    expectError(() => splitRoundCash(input(bad)));
    expectError(() => splitRoundCash(input('1', bad)));
  }
  expectError(() => splitRoundCash({ ...input('1'), rulesVersion: 'playpot-v1.2' }), 'UNSUPPORTED_RULES_VERSION');
  expectError(() => splitRoundCash({ ...input('1'), rulesVersion: '' }), 'UNSUPPORTED_RULES_VERSION');
  const accessor = { get participationAtoms() { throw new Error('secret sensitive detail'); } };
  expectError(() => splitRoundCash(accessor));
});
