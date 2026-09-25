import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mapRandomToTicket } from '../src/adapters/random-ticket-mapper/index.ts';

const vectors = JSON.parse(readFileSync(new URL('./random-ticket-mapper-vectors.json', import.meta.url), 'utf8'));

const map = (randomWidthBits, randomValue, totalTickets) =>
  mapRandomToTicket({ randomWidthBits, randomValue: String(randomValue), totalTickets: String(totalTickets) });

// Floor-division formulation, deliberately different from a remainder-based implementation.
function reference(width, total, value) {
  const space = 1n << BigInt(width);
  const limit = total * (space / total);
  if (value < limit) {
    return { outcome: 'mapped', acceptanceLimit: String(limit), ticketNumber: String(value - total * (value / total) + 1n) };
  }
  return { outcome: 'unmappable', acceptanceLimit: String(limit), ticketNumber: null };
}

function assertMapping(actual, width, total, value) {
  const expected = reference(width, total, value);
  assert.equal(actual.outcome, expected.outcome, `outcome for W=${width} N=${total} r=${value}`);
  assert.equal(actual.ticketNumber, expected.ticketNumber, `ticket for W=${width} N=${total} r=${value}`);
  assert.equal(actual.acceptanceLimit, expected.acceptanceLimit, `limit for W=${width} N=${total}`);
}

test('RM01 a single ticket receives every value in the declared domain', () => {
  for (const width of [1, 8, 256]) {
    const space = 1n << BigInt(width);
    for (const value of [0n, 1n, space - 1n]) {
      const result = map(width, value, 1n);
      assert.equal(result.outcome, 'mapped');
      assert.equal(result.ticketNumber, '1');
      assert.equal(result.acceptanceLimit, String(space));
    }
  }
});

test('RM02 exhaustive small widths give every ticket exactly equal acceptance', () => {
  for (let width = 1; width <= 6; width++) {
    const space = 1n << BigInt(width);
    for (let total = 1n; total <= space; total++) {
      const counts = new Map();
      let unmappable = 0n;
      for (let value = 0n; value < space; value++) {
        const result = map(width, value, total);
        if (result.outcome === 'unmappable') {
          assert.equal(result.ticketNumber, null);
          unmappable++;
          continue;
        }
        assert.equal(result.ticketNumber, String((value % total) + 1n));
        counts.set(result.ticketNumber, (counts.get(result.ticketNumber) ?? 0n) + 1n);
      }
      assert.equal(BigInt(counts.size), total, `every ticket reachable for W=${width} N=${total}`);
      for (const count of counts.values()) assert.equal(count, space / total, `equal count for W=${width} N=${total}`);
      assert.equal(unmappable, space % total, `rejection zone size for W=${width} N=${total}`);
    }
  }
});

test('RM03 boundary values around each cycle and the acceptance limit', () => {
  for (const [width, total] of [[4, 3n], [8, 100n], [8, 255n], [64, 1000003n], [256, 18315n]]) {
    const space = 1n << BigInt(width);
    const limit = total * (space / total);
    const points = [0n, total - 1n, limit - 1n, space - 1n];
    if (2n * total <= limit) points.push(total);
    if (limit < space) points.push(limit);
    for (const value of points) assertMapping(map(width, value, total), width, total, value);
    assert.equal(map(width, 0n, total).ticketNumber, '1');
    assert.equal(map(width, total - 1n, total).ticketNumber, String(total));
    assert.equal(map(width, limit - 1n, total).ticketNumber, String(total));
    if (limit < space) {
      assert.equal(map(width, limit, total).outcome, 'unmappable');
      assert.equal(map(width, space - 1n, total).outcome, 'unmappable');
    }
  }
});

test('RM04 ticket counts dividing the value space have no rejection zone', () => {
  for (const [width, total] of [[8, 1n], [8, 2n], [8, 128n], [8, 256n], [256, 1n << 200n], [256, 1n << 256n]]) {
    const space = 1n << BigInt(width);
    const last = map(width, space - 1n, total);
    assert.equal(last.acceptanceLimit, String(space));
    assert.equal(last.outcome, 'mapped');
    assert.equal(last.ticketNumber, String(total));
  }
  assert.equal(map(256, (1n << 256n) - 1n, 1n << 256n).ticketNumber, String(1n << 256n));
});

test('RM05 independent Python vectors match every field and error code', () => {
  assert.equal(vectors.schemaVersion, 1);
  assert.equal(vectors.algorithm, 'rejection-sampling-v1');
  assert.equal(vectors.cases.length, 49);
  const anchors = new Map(vectors.cases.map(item => [item.id, item]));
  assert.deepEqual(anchors.get('V09').input, { randomWidthBits: 4, randomValue: '15', totalTickets: '3' });
  assert.deepEqual(anchors.get('V09').expected, { outcome: 'unmappable', acceptanceLimit: '15', ticketNumber: null });
  assert.deepEqual(anchors.get('V15').expected, { outcome: 'mapped', acceptanceLimit: '200', ticketNumber: '100' });
  let mapped = 0, unmappable = 0, errors = 0;
  for (const { id, input, expected } of vectors.cases) {
    if (expected.error) {
      assert.throws(() => mapRandomToTicket(input), error => error.code === expected.error, id);
      errors++;
      continue;
    }
    const result = mapRandomToTicket(input);
    assert.equal(result.randomWidthBits, input.randomWidthBits, id);
    assert.equal(result.randomValue, input.randomValue, id);
    assert.equal(result.totalTickets, input.totalTickets, id);
    assert.equal(result.outcome, expected.outcome, id);
    assert.equal(result.ticketNumber, expected.ticketNumber, id);
    assert.equal(result.acceptanceLimit, expected.acceptanceLimit, id);
    if (result.outcome === 'mapped') mapped++;
    else unmappable++;
  }
  assert.deepEqual({ mapped, unmappable, errors }, { mapped: 33, unmappable: 13, errors: 3 });
});

test('RM06 values beyond the safe integer range stay exact', () => {
  const total = 9007199254740993n;
  assert.equal(map(64, total - 1n, total).ticketNumber, '9007199254740993');
  assert.equal(map(64, total, total).ticketNumber, '1');
  const large = (1n << 64n) + 13n;
  const value = (1n << 255n) + 987654321987654321n;
  assertMapping(map(256, value, large), 256, large, value);
  assert.equal(map(256, value, large).ticketNumber, String((value % large) + 1n));
});

test('RM07 output shape is exact, frozen, detached and leaves the input untouched', () => {
  const input = { randomWidthBits: 4, randomValue: '14', totalTickets: '3' };
  const snapshot = JSON.stringify(input);
  const first = mapRandomToTicket(input);
  const second = mapRandomToTicket(input);
  assert.deepEqual(Object.keys(first).sort(), [
    'acceptanceLimit', 'algorithm', 'assurance', 'executionKind', 'outcome',
    'randomValue', 'randomWidthBits', 'schemaVersion', 'ticketNumber', 'totalTickets',
  ]);
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.executionKind, 'simulated-random-ticket-mapping');
  assert.equal(first.algorithm, 'rejection-sampling-v1');
  assert.equal(first.assurance, 'supplied-random-value-only');
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(Object.isFrozen(input), false);
  const rejected = mapRandomToTicket({ randomWidthBits: 4, randomValue: '15', totalTickets: '3' });
  assert.equal(Object.isFrozen(rejected), true);
  assert.deepEqual(Object.keys(rejected).sort(), Object.keys(first).sort());
  assert.equal(rejected.ticketNumber, null);
});

test('RM08 identical input always produces identical output', () => {
  const input = { randomWidthBits: 256, randomValue: String((1n << 200n) + 7n), totalTickets: '18315' };
  const outputs = [1, 2, 3].map(() => JSON.stringify(mapRandomToTicket(input)));
  assert.equal(new Set(outputs).size, 1);
});

test('RM09 the declared width is part of the result, not an optional hint', () => {
  assert.equal(map(4, 15n, 3n).outcome, 'unmappable');
  const wider = map(8, 15n, 3n);
  assert.equal(wider.outcome, 'mapped');
  assert.equal(wider.ticketNumber, '1');
  assert.equal(map(8, 255n, 3n).outcome, 'unmappable');
  assert.equal(map(9, 255n, 3n).ticketNumber, '1');
});
