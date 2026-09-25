import { createHash } from 'node:crypto';

export const clone = value => structuredClone(value);
export const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Expected values are assembled independently from the reviewed contract. */
export function taskFixture(changes = {}) {
  const config = {
    realmId: 'technical-task-one',
    scope: { mode: 'local-mock', environmentId: 'unit-tests', schemaVersion: 1,
      scenarioId: 'technical-receipt', scenarioRevision: 0 },
    callerId: 'local-test-operator', taskKind: 'record-fixture-receipt-v1',
    fixture: { fixtureId: 'receipt-fixture-one', content: 'abc' },
    limits: { maxPortCalls: 4, maxApplyCalls: 1, maxElapsedMs: 1000, maxInputBytes: 4096, maxStateBytes: 4096 },
    ...clone(changes),
  };
  const fixtureDigest = sha256(config.fixture.content);
  const intent = { realmId: config.realmId, scope: config.scope, taskKind: config.taskKind,
    fixtureId: config.fixture.fixtureId, fixtureDigest };
  const intentDigest = sha256('play402-technical-task-intent-v1:' + canonical(intent));
  const workId = 'task-' + intentDigest;
  const digest = sha256('play402-technical-task-config-v1:' + canonical(config));
  const receipt = { schemaVersion: 1, executionKind: 'simulated-task-receipt', workId, intentDigest,
    fixtureId: config.fixture.fixtureId, fixtureDigest, effectSequence: 1 };
  const context = { kind: 'local-task-test-context', realmId: config.realmId, scope: clone(config.scope),
    callerId: config.callerId, capability: config.taskKind };
  const request = { requestId: 'request-one', deliveryId: 'delivery-one', workId,
    budget: { maxPortCalls: config.limits.maxPortCalls, maxApplyCalls: 1, maxElapsedMs: 100 } };
  return { config, context, request, receipt, binding: { config: clone(config), digest, workId, intentDigest, fixtureDigest },
    checkpoint: { schemaVersion: 1, bindingDigest: digest, workId, completion: null },
    effect: { schemaVersion: 1, bindingDigest: digest, workId, receipt: null } };
}

export function expectedResult(fixture, changes = {}) {
  return {
    schemaVersion: 1, executionKind: 'simulated-bounded-task',
    requestId: fixture.request.requestId, deliveryId: fixture.request.deliveryId, workId: fixture.binding.workId,
    status: 'completed', reason: 'receipt-and-checkpoint-confirmed',
    progress: { confirmedEffect: 1, checkpoint: 'completed', remainingEffects: 0 },
    usage: { portCalls: 4, applyCalls: 1, elapsedMs: 0 }, receipt: fixture.receipt,
    ...changes,
  };
}

export function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
