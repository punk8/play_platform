import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCapability, parseRuleEvidence } from '../src/modules/foundation/capabilities.ts';

// Independent technical fixtures: these do not approve any product rule.
const rule = (patch = {}) => ({
  ruleId: 'TEST-RULE', evidenceStatus: 'documented-compatible',
  sources: [{ documentId: 'technical-fixture', locator: 'case-1' }], ...patch,
});
const capability = (patch = {}) => ({
  capabilityId: 'test-no-funds-action', displayImplemented: true,
  localExecutionImplemented: true, requiredRuleIds: ['TEST-RULE'], ...patch,
});
const environment = (mode = 'local-mock') => ({ mode, environmentId: 'test-local', schemaVersion: 1 });
const approvedRule = () => rule({ localAdoption: { reference: 'technical-fixture-only' } });
const reasons = (result) => result.blockers.map(({ code }) => code);

test('FT03: a documented rule is evidence, not permission to execute it', () => {
  const result = evaluateCapability(environment(), capability(), [rule()]);
  assert.equal(result.designReady, true);
  assert.equal(result.canDisplay, true);
  assert.equal(result.canExecuteLocally, false);
  assert.deepEqual(reasons(result), ['LOCAL_ADOPTION_MISSING']);
});

test('FT03: explicit local adoption plus implementation permits only the local capability', () => {
  const result = evaluateCapability(environment(), capability(), [approvedRule()]);
  assert.equal(result.canExecuteLocally, true);
  assert.deepEqual(result.blockers, []);
  assert.equal('canExecuteOnChain' in result, false);
});

test('FT03: conflicts, partial evidence and absent evidence block only their dependent action', () => {
  for (const evidenceStatus of ['documented-conflicting', 'documented-incomplete', 'not-found']) {
    const rules = [rule({ evidenceStatus, sources: evidenceStatus === 'not-found' ? [] : rule().sources })];
    const blocked = evaluateCapability(environment(), capability(), rules);
    assert.equal(blocked.designReady, false);
    assert.equal(blocked.canDisplay, true);
    assert.equal(blocked.canExecuteLocally, false);
    assert.ok(reasons(blocked).includes('RULE_UNRESOLVED'));
    const independent = evaluateCapability(environment(), capability({ capabilityId: 'read-history', requiredRuleIds: [] }), rules);
    assert.equal(independent.canExecuteLocally, true);
    assert.equal(independent.designReady, true);
  }
});

test('FT03: missing rule records fail closed instead of disappearing from requirements', () => {
  const result = evaluateCapability(environment(), capability(), []);
  assert.equal(result.designReady, false);
  assert.equal(result.canExecuteLocally, false);
  assert.deepEqual(result.blockers, [{ code: 'RULE_MISSING', ruleId: 'TEST-RULE' }]);
});

test('FT03: implementation and evidence are reported independently', () => {
  const result = evaluateCapability(environment(), capability({ displayImplemented: false, localExecutionImplemented: false }), [approvedRule()]);
  assert.equal(result.designReady, true);
  assert.equal(result.canDisplay, false);
  assert.equal(result.canExecuteLocally, false);
  assert.ok(reasons(result).includes('IMPLEMENTATION_MISSING'));
});

test('FT10 partial: demo and testnet contexts never enable a local action', () => {
  for (const mode of ['demo', 'testnet']) {
    const result = evaluateCapability(environment(mode), capability(), [approvedRule()]);
    assert.equal(result.canExecuteLocally, false);
    assert.ok(reasons(result).includes('NOT_LOCAL_MOCK'));
  }
});

test('FT03: invalid or duplicate rule evidence is rejected, not last-writer-wins', () => {
  const invalid = (fn) => assert.throws(fn, { code: 'INVALID_INPUT' });
  invalid(() => evaluateCapability(environment(), capability(), [rule(), approvedRule()]));
  invalid(() => parseRuleEvidence(rule({ evidenceStatus: 'approved' })));
  invalid(() => parseRuleEvidence(rule({ sources: [] })));
  invalid(() => parseRuleEvidence(rule({ localAdoption: { reference: '' } })));
  invalid(() => parseRuleEvidence(rule({ evidenceStatus: 'documented-conflicting', localAdoption: { reference: 'test' } })));
  invalid(() => evaluateCapability(environment(), capability({ localExecutionImplemented: 'true' }), [rule()]));
  invalid(() => evaluateCapability(environment(), capability({ requiredRuleIds: ['TEST-RULE', 'TEST-RULE'] }), [rule()]));
  invalid(() => evaluateCapability(environment(), capability({ canExecuteLocally: true }), [rule()]));
});

test('FT03: parsed evidence and capability results are immutable and serializable', () => {
  const input = approvedRule();
  const parsed = parseRuleEvidence(input);
  input.sources[0].locator = 'changed';
  input.localAdoption.reference = 'changed';
  assert.equal(parsed.sources[0].locator, 'case-1');
  assert.equal(parsed.localAdoption.reference, 'technical-fixture-only');
  assert.ok(Object.isFrozen(parsed.sources[0]));
  assert.ok(Object.isFrozen(parsed.localAdoption));
  const result = evaluateCapability(environment(), capability(), [rule()]);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.blockers));
  assert.ok(Object.isFrozen(result.blockers[0]));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('review regression: sparse arrays cannot stand in for evidence or rule identifiers', () => {
  assert.throws(() => parseRuleEvidence(rule({ sources: Array(1) })), { code: 'INVALID_INPUT' });
  assert.throws(() => evaluateCapability(environment(), capability({ requiredRuleIds: Array(1) }), [rule()]), { code: 'INVALID_INPUT' });
  assert.throws(() => evaluateCapability(environment(), capability(), Array(1)), { code: 'INVALID_INPUT' });
});
