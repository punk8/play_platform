import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAtoms, formatBps, formatUtc, ratioBps } from '../src/lib/platform/format.ts';

test('PF01 atoms render as grouped decimals by truncation, never by rounding', () => {
  assert.equal(formatAtoms('1234567890', 6, 2), '1,234.56');
  assert.equal(formatAtoms('1234567899', 6, 2), '1,234.56');
  assert.equal(formatAtoms('15000000', 6), '15.00');
  assert.equal(formatAtoms('0', 18), '0.00');
  assert.equal(formatAtoms('5', 6, 2), '0.00');
  assert.equal(formatAtoms('5', 6, 6), '0.000005');
  assert.equal(formatAtoms('150000000000000000000', 18, 0), '150');
  assert.equal(formatAtoms('999999999999999999999999999', 18, 4), '999,999,999.9999');
  assert.equal(formatAtoms('-2500000', 6, 2), '-2.50');
  assert.throws(() => formatAtoms('1e5', 6));
  assert.throws(() => formatAtoms('01', 6));
});

test('PF02 basis points and ratios', () => {
  assert.equal(formatBps('2000'), '20.00%');
  assert.equal(formatBps(5), '0.05%');
  assert.equal(formatBps('10000'), '100.00%');
  assert.equal(ratioBps('150', '1000'), '1500');
  assert.equal(ratioBps('1', '3'), '3333');
  assert.equal(ratioBps('5', '0'), null);
  assert.equal(ratioBps('0', '7'), '0');
});

test('PF03 timestamps render in UTC without locale dependence', () => {
  assert.equal(formatUtc('1800000000'), '2027-01-15 08:00 UTC');
  assert.equal(formatUtc(0), '1970-01-01 00:00 UTC');
  assert.throws(() => formatUtc('soon'));
});
