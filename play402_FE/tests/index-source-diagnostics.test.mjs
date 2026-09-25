import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSourceObservations,
  diagnoseSource,
  readSourceDiagnostics,
} from '../src/adapters/index-source-diagnostics/index.ts';
import { clientParticipationSetup } from './client-participation-fixtures.mjs';
import {
  cloneDiagnostic,
  diagnosticBinding,
  diagnosticExpectation,
  diagnosticFixedView,
  diagnosticLimits,
  diagnosticObservation,
  diagnosticPair,
  diagnosticPoint,
  diagnosticResponse,
} from './index-source-diagnostics-fixtures.mjs';

const diagnose = (observation = diagnosticObservation(), expectation = diagnosticExpectation(), limits = diagnosticLimits) =>
  diagnoseSource(expectation, observation, limits);
const compare = ({ leftExpectation, leftObservation, rightExpectation, rightObservation } = diagnosticPair()) =>
  compareSourceObservations(leftExpectation, leftObservation, rightExpectation, rightObservation, diagnosticLimits);

test('SD01 complete nonempty observations expose diagnostic facts without business rows', () => {
  const expectation = diagnosticExpectation(), observation = diagnosticObservation();
  const before = cloneDiagnostic({ expectation, observation });
  const result = diagnose(observation, expectation);
  assert.equal(result.status, 'nonempty');
  assert.equal(result.rowCount, 2);
  assert.equal(result.executionKind, 'simulated-index-source');
  assert.deepEqual(result.binding, expectation.binding);
  assert.equal(result.observedAtMs, observation.observedAtMs);
  assert.equal(result.finality, 'unknown');
  assert.equal('rows' in result, false);
  assert.equal('response' in result, false);
  assert.equal(JSON.stringify(result).includes('row-a'), false);
  assert.deepEqual({ expectation, observation }, before);
});

test('SD02 a complete empty observation is empty only for its own observation', () => {
  const result = diagnose(diagnosticObservation({ response: diagnosticResponse('complete', []) }));
  assert.equal(result.status, 'empty');
  assert.equal(result.rowCount, 0);
  assert.equal(result.finality, 'unknown');
  assert.equal('transaction' in result, false);
});

test('SD03 not-ready remains distinct from null and a missing result root', () => {
  const result = diagnose(diagnosticObservation({ response: diagnosticResponse('not-ready') }));
  assert.equal(result.status, 'not-ready');
  assert.equal(result.rowCount, null);
  for (const value of [null, diagnosticObservation({ response: null })]) assert.equal(diagnose(value).status, 'invalid');
  const missing = diagnosticObservation();
  delete missing.response;
  assert.equal(diagnose(missing).status, 'invalid');
  assert.equal(diagnose(diagnosticObservation({ response: diagnosticResponse('complete') })).status, 'invalid');
});

test('SD04 transport unavailability and thrown reads stay safe and are not retried', async () => {
  const observation = diagnosticObservation({ response: diagnosticResponse('unavailable') });
  assert.equal(diagnose(observation).status, 'unavailable');
  assert.equal(diagnose(observation).rowCount, null);
  let attempts = 0;
  const result = await readSourceDiagnostics(diagnosticExpectation(), async () => {
    attempts += 1;
    throw new Error('private-url-and-provider-credential');
  }, diagnosticLimits);
  assert.equal(attempts, 1);
  assert.deepEqual(result, {
    schemaVersion: 1,
    executionKind: 'simulated-index-source',
    status: 'unavailable',
    reason: 'read-failed',
  });
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('SD05 malformed integers and unrecognized input fields are invalid', () => {
  for (const position of ['01', '-1', '1.5', '1e3', '', 100]) {
    assert.equal(diagnose(diagnosticObservation({ progress: diagnosticPoint({ position }) })).status, 'invalid');
  }
  assert.equal(diagnose(diagnosticObservation({ unknownField: true })).status, 'invalid');
  assert.equal(diagnose(diagnosticObservation({ executionKind: 'hosted-index-source' })).status, 'invalid');
});

test('SD05 getters and sparse arrays are rejected without executing user accessors', () => {
  let calls = 0;
  const observation = diagnosticObservation();
  Object.defineProperty(observation, 'progress', { enumerable: true, get() { calls += 1; return diagnosticPoint(); } });
  assert.equal(diagnose(observation).status, 'invalid');
  assert.equal(calls, 0);
  const rows = ['row-a', 'row-b'];
  delete rows[0];
  assert.equal(diagnose(diagnosticObservation({ response: diagnosticResponse('complete', rows) })).status, 'invalid');
});

test('SD05 explicit row and input-byte capacities reject oversized observations', () => {
  const rowResult = diagnose(diagnosticObservation(), diagnosticExpectation(), { ...diagnosticLimits, maxRows: 1 });
  assert.equal(rowResult.status, 'capacity');
  const byteResult = diagnose(diagnosticObservation(), diagnosticExpectation(), { ...diagnosticLimits, maxBytes: 64 });
  assert.equal(byteResult.status, 'capacity');
});

test('SD06 each trusted binding field is checked independently before publishing facts', () => {
  const changes = [
    binding => { binding.requestId = 'another-request'; },
    binding => { binding.scope.scenarioId = 'another-scenario'; },
    binding => { binding.scope.environmentId = 'another-environment'; },
    binding => { binding.scope.scenarioRevision = 1; },
    binding => { binding.sourceId = 'another-source'; },
    binding => { binding.deploymentId = 'another-deployment'; },
    binding => { binding.modelVersion = 'another-model'; },
    binding => { binding.queryKey = 'another-query'; },
  ];
  for (const change of changes) {
    const observation = cloneDiagnostic(diagnosticObservation());
    change(observation.binding);
    assert.deepEqual(diagnose(observation), {
      schemaVersion: 1,
      executionKind: 'simulated-index-source',
      status: 'binding-mismatch',
      reason: 'binding-mismatch',
    });
  }
});

test('SD07 clean completion coexists with missing progress, fixed-view, and finality evidence', () => {
  const result = diagnose(
    diagnosticObservation({ progress: null, fixedView: null }),
    diagnosticExpectation({ reference: null, capabilities: { fixedReference: 'unknown', historical: 'unknown' } }),
  );
  assert.equal(result.status, 'nonempty');
  assert.equal(result.progress.state, 'unknown');
  assert.equal(result.progress.index, null);
  assert.equal(result.progress.reference, null);
  assert.equal(result.progress.distance, null);
  assert.equal(result.fixedView, null);
  assert.deepEqual(result.capabilities, { fixedReference: 'unknown', historical: 'unknown' });
  assert.equal(result.finality, 'unknown');
});

test('SD08 exact same-branch progress reports a distance without refresh policy', () => {
  const result = diagnose(diagnosticObservation(), diagnosticExpectation({ reference: diagnosticPoint({ position: '110' }) }));
  assert.equal(result.progress.state, 'observed-behind');
  assert.equal(result.progress.distance, '10');
  assert.equal(result.progress.index.position, '100');
  assert.equal(result.progress.reference.position, '110');
  assert.equal(result.finality, 'unknown');
  assert.equal('refresh' in result, false);
  const large = diagnose(
    diagnosticObservation({ progress: diagnosticPoint({ position: '90071992547409931234567890' }) }),
    diagnosticExpectation({ reference: diagnosticPoint({ position: '90071992547409931234567880' }) }),
  );
  assert.equal(large.progress.state, 'observed-ahead');
  assert.equal(large.progress.distance, '10');
});

test('SD09 aligned observations do not imply finality or comparable foreign branches', () => {
  const aligned = diagnose();
  assert.equal(aligned.progress.state, 'observed-aligned');
  assert.equal(aligned.progress.distance, '0');
  assert.equal(aligned.finality, 'unknown');
  for (const patch of [{ domainId: 'another-domain' }, { branchId: 'another-branch' }, { branchId: null }]) {
    const result = diagnose(diagnosticObservation({ progress: diagnosticPoint(patch) }));
    assert.equal(result.progress.state, 'unknown');
    assert.equal(result.progress.distance, null);
    assert.equal(result.finality, 'unknown');
  }
});

test('SD10 provider-synced cannot replace a separately trusted reference', () => {
  const result = diagnose(diagnosticObservation({ providerSynced: true }), diagnosticExpectation({ reference: null }));
  assert.equal(result.providerSynced, true);
  assert.equal(result.progress.state, 'unknown');
  assert.equal(result.progress.reference, null);
  assert.equal(result.progress.distance, null);
  assert.equal(result.finality, 'unknown');
  const injected = diagnosticObservation();
  injected.reference = diagnosticPoint({ position: '100' });
  assert.equal(diagnose(injected, diagnosticExpectation({ reference: null })).status, 'invalid');
});

test('SD11 partial data and errors-only responses are not clean success or empty', () => {
  const partial = diagnose(diagnosticObservation({ response: diagnosticResponse('partial-error', ['row-a']) }));
  assert.equal(partial.status, 'partial-error');
  assert.equal(partial.rowCount, null);
  assert.deepEqual(partial.errorCodes, ['query-error']);
  const queryError = diagnose(diagnosticObservation({ response: diagnosticResponse('query-error') }));
  assert.equal(queryError.status, 'query-error');
  assert.equal(queryError.rowCount, null);
  assert.deepEqual(queryError.errorCodes, ['query-error']);
  assert.equal(diagnose(diagnosticObservation({ response: { kind: 'complete', rows: [], errors: ['query-error'] } })).status, 'invalid');
});

test('SD12 source failure leaves confirmed transactions, balances, tickets, and projection unchanged', async () => {
  const h = await clientParticipationSetup();
  const transaction = h.buy('diagnostic-confirmed', '1');
  assert.equal(transaction.status, 'confirmed');
  const before = cloneDiagnostic({ ledger: h.ledger.read(), projection: h.model.read(), checkpoints: h.store.checkpoints(h.scope) });
  const result = diagnose(diagnosticObservation({ response: diagnosticResponse('query-error') }));
  assert.equal(result.status, 'query-error');
  assert.deepEqual({ ledger: h.ledger.read(), projection: h.model.read(), checkpoints: h.store.checkpoints(h.scope) }, before);
  assert.equal(h.ledger.read().transactions.find(value => value.ref.id === transaction.ref.id).status, 'confirmed');
});

test('SD13 matching supported immutable references compare compatible across distinct requests', () => {
  const pair = diagnosticPair();
  assert.notEqual(pair.leftExpectation.binding.requestId, pair.rightExpectation.binding.requestId);
  assert.equal(compare(pair).status, 'compatible');
  pair.rightObservation.response.rows = ['different-technical-row'];
  assert.equal(compare(pair).status, 'compatible');
});

test('SD14 independently valid changed source, deployment, model, and query identities conflict', () => {
  for (const patch of [
    { sourceId: 'source-two' },
    { deploymentId: 'deployment-two' },
    { modelVersion: 'model-two' },
    { queryKey: 'another-query' },
    { scope: { ...diagnosticBinding().scope, scenarioId: 'different-scenario' } },
  ]) {
    const pair = diagnosticPair(patch);
    assert.equal(diagnose(pair.rightObservation, pair.rightExpectation).status, 'nonempty');
    assert.equal(compare(pair).status, 'conflict');
  }
  assert.equal(compare(diagnosticPair({}, { fixedView: diagnosticFixedView({ branchId: 'branch-two' }) })).status, 'conflict');
});

test('SD15 equal anchor positions without supported immutable references are insufficient', () => {
  const pair = diagnosticPair();
  pair.leftObservation.fixedView = diagnosticFixedView({ referenceId: null, branchId: null });
  pair.rightObservation.fixedView = diagnosticFixedView({ referenceId: null, branchId: null });
  assert.equal(compare(pair).status, 'insufficient-evidence');
});

test('SD16 unknown and unsupported capabilities remain distinct and cannot justify fixed views', () => {
  for (const capability of ['unknown', 'unsupported']) {
    for (const field of ['fixedReference', 'historical']) {
      const pair = diagnosticPair();
      pair.leftExpectation.capabilities[field] = capability;
      pair.rightExpectation.capabilities[field] = capability;
      const result = diagnose(pair.leftObservation, pair.leftExpectation);
      assert.equal(result.capabilities[field], capability);
      assert.equal(compare(pair).status, 'insufficient-evidence');
    }
  }
  const claimed = diagnosticObservation({ capabilities: { fixedReference: 'supported', historical: 'supported' } });
  assert.equal(diagnose(claimed).status, 'invalid');
});

test('SD17 an advancing observed head does not rewrite an unchanged fixed-view anchor', () => {
  const pair = diagnosticPair({}, { progress: diagnosticPoint({ position: '150', observedAtMs: 2000 }), observedAtMs: 2000 });
  pair.rightExpectation.reference = diagnosticPoint({ position: '160', observedAtMs: 2100 });
  const before = cloneDiagnostic(pair);
  assert.equal(compare(pair).status, 'compatible');
  const result = diagnose(pair.rightObservation, pair.rightExpectation);
  assert.equal(result.progress.state, 'observed-behind');
  assert.equal(result.fixedView.position, '100');
  assert.equal(result.fixedView.referenceId, 'immutable-reference-one');
  assert.equal(result.finality, 'unknown');
  assert.deepEqual(pair, before);
});

test('SD18 invalidated and temporarily unavailable references remain different facts', () => {
  const invalidated = diagnosticPair({}, { fixedView: diagnosticFixedView({ state: 'invalidated' }) });
  const unavailable = diagnosticPair({}, { fixedView: diagnosticFixedView({ state: 'unavailable' }) });
  assert.equal(diagnose(invalidated.rightObservation, invalidated.rightExpectation).fixedView.state, 'invalidated');
  assert.equal(diagnose(unavailable.rightObservation, unavailable.rightExpectation).fixedView.state, 'unavailable');
  assert.equal(compare(invalidated).status, 'conflict');
  assert.equal(compare(unavailable).status, 'insufficient-evidence');
  assert.equal(unavailable.rightObservation.fixedView.referenceId, 'immutable-reference-one');
});

test('SD19 late request or query responses do not satisfy a newer trusted expectation', () => {
  for (const binding of [diagnosticBinding({ requestId: 'request-two' }), diagnosticBinding({ queryKey: 'query-two' })]) {
    const result = diagnose(diagnosticObservation(), diagnosticExpectation({ binding }));
    assert.equal(result.status, 'binding-mismatch');
    assert.equal('rowCount' in result, false);
    assert.equal('fixedView' in result, false);
  }
});

test('SD20 normalized observations are detached, immutable, and contain only safe diagnostic facts', () => {
  const expectation = diagnosticExpectation(), observation = diagnosticObservation();
  const result = diagnose(observation, expectation);
  const saved = cloneDiagnostic(result);
  observation.response.rows.push('later-row');
  observation.progress.position = '200';
  observation.fixedView.referenceId = 'later-reference';
  expectation.reference.position = '300';
  expectation.capabilities.historical = 'unsupported';
  assert.deepEqual(result, saved);
  const assertFrozen = value => {
    if (value === null || typeof value !== 'object') return;
    assert.equal(Object.isFrozen(value), true);
    for (const nested of Object.values(value)) assertFrozen(nested);
  };
  assertFrozen(result);
  for (const field of ['transaction', 'balance', 'ticketCount', 'amountAtoms', 'endpoint', 'rows']) assert.equal(field in result, false);
});

test('SD21 equal immutable reference strings cannot hide contradictory anchors', () => {
  for (const patch of [{ domainId: 'domain-two' }, { position: '101' }, { branchId: 'branch-two' }]) {
    const pair = diagnosticPair({}, { fixedView: diagnosticFixedView(patch) });
    assert.equal(pair.leftObservation.fixedView.referenceId, pair.rightObservation.fixedView.referenceId);
    assert.equal(compare(pair).status, 'conflict');
  }
  assert.equal(compare(diagnosticPair({}, { fixedView: diagnosticFixedView({ referenceId: 'reference-two' }) })).status, 'conflict');
});
