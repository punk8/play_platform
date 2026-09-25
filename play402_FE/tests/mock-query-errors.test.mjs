import test from 'node:test';
import assert from 'node:assert/strict';
import { MockQueryError, queryFailure } from '../src/adapters/mock/query-errors.ts';
import { FoundationError } from '../src/modules/foundation/validation.ts';
import { queryRequest, querySetup } from './mock-query-fixtures.mjs';
import { scope } from './mock-fixtures.mjs';

test('WP05: known query errors have stable safe messages and request correlation, without error internals', () => {
  const codes = ['QUERY_MISMATCH', 'CURSOR_UNAVAILABLE', 'SOURCE_NOT_READY', 'SOURCE_UNAVAILABLE', 'SOURCE_INVALID', 'QUERY_CAPACITY_EXCEEDED'];
  for (const code of codes) {
    const error = new MockQueryError(code);
    error.message = 'test-secret-message';
    error.stack = 'test-secret-stack';
    const result = queryFailure('query-1', error);
    assert.equal(result.error.code, code);
    assert.equal(result.requestId, 'query-1');
    assert.ok(!JSON.stringify(result).includes('test-secret'));
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.error));
  }
});

test('WP05: invalid inputs and context mismatch remain distinct safe query failures', () => {
  for (const code of ['INVALID_INPUT', 'CONTEXT_MISMATCH']) {
    assert.equal(queryFailure('query-1', new FoundationError(code, 'test-secret')).error.code, code);
  }
  assert.equal(queryFailure('query-1', new FoundationError('ASSET_MISMATCH', 'test-secret')).error.code, 'INTERNAL_ERROR');
});

test('WP05: arbitrary thrown values or spoofed error codes cannot supply response messages', () => {
  for (const error of [new Error('test-secret'), 'test-secret', null, { code: 'SOURCE_NOT_READY', message: 'test-secret' }]) {
    const result = queryFailure('query-1', error);
    assert.equal(result.error.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(result).includes('test-secret'));
  }
  let touched = false;
  const error = {};
  Object.defineProperty(error, 'message', { get() { touched = true; return 'test-secret'; } });
  assert.equal(queryFailure('query-1', error).error.code, 'INTERNAL_ERROR');
  assert.equal(touched, false);
});

test('WP05: invalid correlation IDs are not echoed and unknown query error codes are rejected', () => {
  for (const id of [undefined, null, {}, '', 'test secret id', 'a'.repeat(129)]) assert.equal(queryFailure(id, new Error()).requestId, null);
  assert.throws(() => new MockQueryError('INVENTED'));
});

test('review regression: actual query exceptions retain safe error categories across module loading boundaries', () => {
  const { query } = querySetup();
  for (const [current, request, expected] of [
    [scope, queryRequest({ pageSize: 0 }), 'INVALID_INPUT'],
    [{ ...scope, scenarioRevision: 1 }, queryRequest(), 'CONTEXT_MISMATCH'],
    [scope, queryRequest({ cursor: 'unknown' }), 'CURSOR_UNAVAILABLE'],
  ]) {
    let failure;
    try { query.read(current, request); } catch (error) { failure = queryFailure(request.requestId, error); }
    assert.equal(failure.error.code, expected);
  }
});

test('WP05: error-code accessors are never invoked and known errors retain their original category', () => {
  let touched = false;
  const foundation = new FoundationError('INVALID_INPUT', 'test-secret');
  Object.defineProperty(foundation, 'code', { get() { touched = true; return 'INVALID_INPUT'; } });
  assert.equal(queryFailure('query-1', foundation).error.code, 'INTERNAL_ERROR');
  const known = new MockQueryError('CURSOR_UNAVAILABLE');
  Object.defineProperty(known, 'code', { get() { touched = true; return 'SOURCE_NOT_READY'; } });
  assert.equal(queryFailure('query-1', known).error.code, 'CURSOR_UNAVAILABLE');
  assert.equal(touched, false);
});
