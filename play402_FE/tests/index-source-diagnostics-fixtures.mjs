import { participationScope } from './participation-fixtures.mjs';

export const diagnosticLimits = Object.freeze({
  maxBytes: 32768,
  maxNodes: 2048,
  maxDepth: 12,
  maxRows: 32,
});

export const cloneDiagnostic = value => JSON.parse(JSON.stringify(value));

export function diagnosticBinding(patch = {}) {
  return {
    scope: participationScope('source-diagnostics'),
    sourceId: 'simulated-source',
    deploymentId: 'deployment-one',
    modelVersion: 'model-one',
    queryKey: 'technical-rows',
    requestId: 'request-one',
    ...patch,
  };
}

export function diagnosticPoint(patch = {}) {
  return { domainId: 'simulated-domain', branchId: 'branch-one', position: '100', observedAtMs: 1000, ...patch };
}

export function diagnosticFixedView(patch = {}) {
  return {
    domainId: 'simulated-domain',
    referenceId: 'immutable-reference-one',
    position: '100',
    branchId: 'branch-one',
    state: 'available',
    ...patch,
  };
}

export function diagnosticExpectation(patch = {}) {
  return {
    binding: diagnosticBinding(),
    reference: diagnosticPoint(),
    capabilities: { fixedReference: 'supported', historical: 'supported' },
    ...patch,
  };
}

// The expected identity is created independently from the observed identity.
export function diagnosticObservation(patch = {}) {
  return {
    schemaVersion: 1,
    executionKind: 'simulated-index-source',
    binding: diagnosticBinding(),
    observedAtMs: 1000,
    progress: diagnosticPoint(),
    fixedView: diagnosticFixedView(),
    providerSynced: null,
    response: { kind: 'complete', rows: ['row-a', 'row-b'], errors: [] },
    ...patch,
  };
}

export function diagnosticResponse(kind, rows = null) {
  return {
    kind,
    rows,
    errors: kind === 'query-error' || kind === 'partial-error' ? ['query-error'] : [],
  };
}

export function diagnosticPair(rightBinding = {}, rightObservation = {}, rightExpectation = {}) {
  return {
    leftExpectation: diagnosticExpectation(),
    leftObservation: diagnosticObservation(),
    rightExpectation: diagnosticExpectation({ binding: diagnosticBinding({ requestId: 'request-two', ...rightBinding }), ...rightExpectation }),
    rightObservation: diagnosticObservation({ binding: diagnosticBinding({ requestId: 'request-two', ...rightBinding }), ...rightObservation }),
  };
}
