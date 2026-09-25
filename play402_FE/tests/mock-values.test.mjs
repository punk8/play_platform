import test from 'node:test';
import assert from 'node:assert/strict';
import { captureJson, hashText } from '../src/adapters/mock/values.ts';

test('WP03: canonical parameters ignore object key order but preserve array order and types', () => {
  const a = captureJson({ z: [1, '1', null], a: { y: true, x: '0.1' } });
  const b = captureJson({ a: { x: '0.1', y: true }, z: [1, '1', null] });
  assert.equal(a.canonical, '{"a":{"x":"0.1","y":true},"z":[1,"1",null]}');
  assert.equal(a.digest, b.digest);
  assert.notEqual(captureJson([1, '1']).digest, captureJson(['1', 1]).digest);
  assert.notEqual(captureJson('1').digest, captureJson(1).digest);
  assert.equal(hashText('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('WP03: payload snapshots are deeply immutable and preserve own __proto__ keys', () => {
  const input = JSON.parse('{"__proto__":{"flag":true},"items":[{"value":"x"}]}');
  const result = captureJson(input);
  input.items[0].value = 'changed';
  assert.equal(result.value.items[0].value, 'x');
  assert.equal(Object.hasOwn(result.value, '__proto__'), true);
  assert.equal({}.flag, undefined);
  assert.ok(Object.isFrozen(result.value.items[0]));
  assert.equal(captureJson(JSON.parse(result.canonical)).canonical, result.canonical);
});

test('WP03: non-JSON, lossy and ambiguous payloads fail without invoking accessors', () => {
  const cycle = {}; cycle.self = cycle;
  const sparse = Array(1);
  const arrayWithExtra = [1]; arrayWithExtra.extra = true;
  let invoked = false;
  const getter = { get value() { invoked = true; return 1; } };
  const toJSON = { toJSON() { invoked = true; return {}; } };
  for (const value of [undefined, 1n, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, cycle, sparse, arrayWithExtra, getter, toJSON, new Date(0), { x: undefined }, [undefined]]) {
    assert.throws(() => captureJson(value), { code: 'INVALID_INPUT' });
  }
  assert.equal(invoked, false);
});

test('WP03: payload size/depth protections are explicit technical limits', () => {
  assert.throws(() => captureJson('x'.repeat(65537)), { code: 'INVALID_INPUT' });
  let deep = null;
  for (let i = 0; i < 20; i++) deep = [deep];
  assert.throws(() => captureJson(deep), { code: 'INVALID_INPUT' });
  assert.throws(() => captureJson(Array(10001).fill(null)), { code: 'INVALID_INPUT' });
});

test('review regression: cumulative byte limits abort before walking the next nested object', () => {
  let touched = false;
  const later = new Proxy({}, { ownKeys() { touched = true; return []; } });
  assert.throws(() => captureJson(['x'.repeat(40000), 'y'.repeat(40000), later]), { code: 'INVALID_INPUT' });
  assert.equal(touched, false);
});
