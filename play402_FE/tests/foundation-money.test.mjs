import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalContext, scenarioScope } from '../src/modules/foundation/context.ts';
import { simulatedAsset } from '../src/modules/foundation/references.ts';
import {
  parseAtoms, parseTicketCount, decimalToAtoms, atomsToDecimal,
  money, addMoney, subtractMoney,
} from '../src/modules/foundation/money.ts';
import { parseRewardAmount } from '../src/modules/foundation/reward-amount.ts';

const scope = scenarioScope(parseLocalContext({
  mode: 'local-mock', environmentId: 'test-local', schemaVersion: 1,
  scenarioId: 'money-fixture', scenarioRevision: 0, clockRevision: 0,
}));
const asset = (patch = {}) => simulatedAsset(scope, { assetId: 'test-6', symbol: 'TEST', decimals: 6, ...patch });
const invalid = (fn, code = 'INVALID_INPUT') => assert.throws(fn, { code });

test('FT02: atom strings preserve values above Number.MAX_SAFE_INTEGER', () => {
  const atoms = '900719925474099312345678901234567890';
  assert.equal(parseAtoms(atoms).toString(), atoms);
  assert.equal(parseAtoms('0'), BigInt(0));
  for (const value of [0, 1n, null, '', '01', '1.0', '1e6', '0x10', '-1', '+1', ' 1', '1\n']) invalid(() => parseAtoms(value));
});

test('FT02: ticket validation requires positive whole strings without a made-up product limit', () => {
  for (const value of ['0', '-1', '1.5', 1, '1e3', '01']) invalid(() => parseTicketCount(value));
  assert.equal(parseTicketCount('1001'), 1001n);
  assert.equal(parseTicketCount('9007199254740993'), 9007199254740993n);
});

test('FT02: fixed decimal vectors are exact at 0, 6 and 18 places', () => {
  const vectors = [
    ['0', 6, '0'], ['1', 0, '1'], ['0.000001', 6, '1'],
    ['6.5', 6, '6500000'], ['0.1', 18, '100000000000000000'],
    ['1.000000000000000001', 18, '1000000000000000001'],
    ['9007199254740993.123456', 6, '9007199254740993123456'],
  ];
  for (const [decimal, precision, atoms] of vectors) {
    assert.equal(decimalToAtoms(decimal, precision), atoms);
    assert.equal(atomsToDecimal(atoms, precision), decimal);
  }
});

test('FT02: decimal input rejects exponent/sign/whitespace and excess precision instead of rounding', () => {
  for (const value of [1.1, '1e6', '-0', '+1', '.1', '1.', '01', ' 1', '1\n', '1,000', '0x10', '1.0000001', '1.0000000']) {
    invalid(() => decimalToAtoms(value, 6));
  }
  invalid(() => decimalToAtoms('1.0', 0));
  for (const precision of [-1, 1.5, 256, '6', NaN, Infinity]) {
    invalid(() => decimalToAtoms('1', precision));
    invalid(() => atomsToDecimal('1', precision));
  }
});

test('FT02: formatting trims only fractional zeros and round-trips deterministic large vectors', () => {
  assert.equal(atomsToDecimal('1000000', 6), '1');
  assert.equal(atomsToDecimal('1001000', 6), '1.001');
  assert.equal(atomsToDecimal('1000', 0), '1000');
  let state = 20260906n;
  for (const precision of [0, 1, 6, 18, 255]) {
    for (let i = 0; i < 100; i++) {
      state = (state * 6364136223846793005n + 1442695040888963407n) % (2n ** 128n);
      assert.equal(decimalToAtoms(atomsToDecimal(state.toString(), precision), precision), state.toString());
    }
  }
});

test('FT02: money arithmetic is exact, immutable and JSON safe', () => {
  const a = money(asset(), '9007199254740993');
  const b = money(asset(), '7');
  const sum = addMoney(a, b);
  assert.equal(sum.amountAtoms, '9007199254741000');
  assert.deepEqual(subtractMoney(sum, b), a);
  assert.equal(subtractMoney(a, a).amountAtoms, '0');
  assert.equal(a.amountAtoms, '9007199254740993');
  assert.ok(Object.isFrozen(sum));
  assert.deepEqual(JSON.parse(JSON.stringify(sum)), sum);
  invalid(() => subtractMoney(b, a), 'INSUFFICIENT_AMOUNT');
});

test('FT01/FT02: same symbol does not permit cross-asset or cross-scenario arithmetic', () => {
  const a = money(asset(), '10');
  const others = [
    asset({ assetId: 'other-test-asset' }), asset({ decimals: 18 }),
    simulatedAsset({ ...scope, scenarioId: 'other' }, { assetId: 'test-6', symbol: 'TEST', decimals: 6 }),
    simulatedAsset({ ...scope, scenarioRevision: 1 }, { assetId: 'test-6', symbol: 'TEST', decimals: 6 }),
  ];
  for (const other of others) {
    invalid(() => addMoney(a, money(other, '1')), 'ASSET_MISMATCH');
    invalid(() => subtractMoney(a, money(other, '1')), 'ASSET_MISMATCH');
  }
});

test('FT03: rule-pending, calculation-pending, zero, ineligible and unavailable are distinct', () => {
  const cases = [
    { status: 'rules-pending', ruleIds: ['R18', 'R21'] },
    { status: 'pending-calculation' },
    { status: 'calculated', amountAtoms: '0', calculationReference: 'test-calculation-zero' },
    { status: 'ineligible', reasonCode: 'test-ineligible' },
    { status: 'unavailable', errorCode: 'test-offline' },
  ].map((value) => parseRewardAmount({ ...value, asset: asset() }));
  assert.equal(new Set(cases.map((value) => value.status)).size, 5);
  for (const value of cases) {
    assert.ok(Object.isFrozen(value));
    assert.equal('amountAtoms' in value, value.status === 'calculated');
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
  }
});

test('FT03: unknown rewards cannot smuggle a zero amount or imply delivery', () => {
  const bad = [
    { status: 'rules-pending', ruleIds: ['R18'], amountAtoms: '0' },
    { status: 'rules-pending', ruleIds: [] },
    { status: 'pending-calculation', amountAtoms: '0' },
    { status: 'calculated', amountAtoms: '0' },
    { status: 'calculated', amountAtoms: '-1', calculationReference: 'test' },
    { status: 'calculated', amountAtoms: '0', calculationReference: 'test', delivered: true },
    { status: 'ineligible' }, { status: 'unavailable' }, { status: 'complete' },
  ];
  for (const value of bad) invalid(() => parseRewardAmount({ ...value, asset: asset() }));
});

test('FT03: reward snapshots cannot be mutated through original arrays or asset input', () => {
  const input = { status: 'rules-pending', ruleIds: ['R18'], asset: structuredClone(asset()) };
  const parsed = parseRewardAmount(input);
  input.ruleIds.push('R21');
  input.asset.decimals = 18;
  assert.deepEqual(parsed.ruleIds, ['R18']);
  assert.equal(parsed.asset.decimals, 6);
  assert.ok(Object.isFrozen(parsed.ruleIds));
});

test('review regression: reward rule IDs cannot contain holes or duplicates', () => {
  for (const ruleIds of [Array(1), ['R18', 'R18'], [null]]) {
    invalid(() => parseRewardAmount({ status: 'rules-pending', ruleIds, asset: asset() }));
  }
});
