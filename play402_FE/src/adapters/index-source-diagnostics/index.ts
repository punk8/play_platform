import { parseScenarioScope, scenarioKey } from '../../modules/foundation/context';
import { identifier, record, revision } from '../../modules/foundation/validation';
import { copyDiagnosticJson, parseDiagnosticLimits, DiagnosticCapacityError, DiagnosticInputError,
  type DiagnosticLimits } from './values';

const executionKind = 'simulated-index-source' as const;
const capabilities = ['supported', 'unsupported', 'unknown'] as const;
const responseKinds = ['complete', 'not-ready', 'unavailable', 'query-error', 'partial-error'] as const;
const errorCodes = ['query-error', 'indexing-error'] as const;
const invalid = (): never => { throw new DiagnosticInputError(); };
function choice<T extends string>(input: unknown, allowed: readonly T[]): T {
  return typeof input === 'string' && allowed.includes(input as T) ? input as T : invalid();
}
function position(input: unknown): string {
  return typeof input === 'string' && /^(0|[1-9][0-9]*)$/.test(input) ? input : invalid();
}
const optionalId = (input: unknown) => input === null ? null : identifier(input, 'diagnostic identity');
function binding(input: unknown) {
  const data = record(input, ['scope', 'sourceId', 'deploymentId', 'modelVersion', 'queryKey', 'requestId'], 'diagnostic binding');
  return Object.freeze({ scope: parseScenarioScope(data.scope), sourceId: identifier(data.sourceId, 'sourceId'),
    deploymentId: identifier(data.deploymentId, 'deploymentId'), modelVersion: identifier(data.modelVersion, 'modelVersion'),
    queryKey: identifier(data.queryKey, 'queryKey'), requestId: identifier(data.requestId, 'requestId') });
}
function point(input: unknown) {
  if (input === null) return null;
  const data = record(input, ['domainId', 'branchId', 'position', 'observedAtMs'], 'diagnostic point');
  return Object.freeze({ domainId: identifier(data.domainId, 'domainId'), branchId: optionalId(data.branchId),
    position: position(data.position), observedAtMs: revision(data.observedAtMs, 'observation time') });
}
function expectation(input: unknown) {
  const data = record(input, ['binding', 'reference', 'capabilities'], 'diagnostic expectation');
  const rawCapabilities = record(data.capabilities, ['fixedReference', 'historical'], 'diagnostic capabilities');
  return Object.freeze({ binding: binding(data.binding), reference: point(data.reference),
    capabilities: Object.freeze({ fixedReference: choice(rawCapabilities.fixedReference, capabilities),
      historical: choice(rawCapabilities.historical, capabilities) }) });
}
function fixedView(input: unknown) {
  if (input === null) return null;
  const data = record(input, ['domainId', 'referenceId', 'position', 'branchId', 'state'], 'diagnostic fixed reference');
  return Object.freeze({ domainId: identifier(data.domainId, 'domainId'), referenceId: optionalId(data.referenceId),
    position: data.position === null ? null : position(data.position), branchId: optionalId(data.branchId),
    state: choice(data.state, ['available', 'unavailable', 'invalidated'] as const) });
}
function observation(input: unknown, limits: DiagnosticLimits) {
  const data = record(input, ['schemaVersion', 'executionKind', 'binding', 'observedAtMs', 'response', 'progress', 'fixedView', 'providerSynced'], 'diagnostic observation');
  if (data.schemaVersion !== 1 || data.executionKind !== executionKind ||
      (data.providerSynced !== null && typeof data.providerSynced !== 'boolean')) return invalid();
  const response = record(data.response, ['kind', 'rows', 'errors'], 'diagnostic response');
  const kind = choice(response.kind, responseKinds);
  if (!Array.isArray(response.errors)) return invalid();
  const errors = Object.freeze(response.errors.map(code => choice(code, errorCodes)));
  let rows: readonly string[] | null = null;
  if (response.rows !== null) {
    if (!Array.isArray(response.rows)) return invalid();
    if (response.rows.length > limits.maxRows) throw new DiagnosticCapacityError();
    rows = Object.freeze(response.rows.map(row => identifier(row, 'diagnostic row')));
    if (new Set(rows).size !== rows.length) return invalid();
  }
  const clean = kind === 'complete', partial = kind === 'partial-error', queryError = kind === 'query-error';
  if ((clean || partial) !== (rows !== null) || (partial || queryError) !== (errors.length > 0)) return invalid();
  return Object.freeze({ binding: binding(data.binding), observedAtMs: revision(data.observedAtMs, 'observation time'),
    response: Object.freeze({ kind, rows, errors }), progress: point(data.progress), fixedView: fixedView(data.fixedView),
    providerSynced: data.providerSynced as boolean | null });
}
type Binding = ReturnType<typeof binding>;
type Point = ReturnType<typeof point>;
function sameSource(left: Binding, right: Binding) {
  return scenarioKey(left.scope) === scenarioKey(right.scope) && left.sourceId === right.sourceId &&
    left.deploymentId === right.deploymentId && left.modelVersion === right.modelVersion;
}
function progress(index: Point, reference: Point) {
  let reason: 'missing-evidence' | 'different-domain' | 'missing-branch' | 'different-branch' | 'compared' = 'compared';
  if (!index || !reference) reason = 'missing-evidence';
  else if (index.domainId !== reference.domainId) reason = 'different-domain';
  else if (index.branchId === null || reference.branchId === null) reason = 'missing-branch';
  else if (index.branchId !== reference.branchId) reason = 'different-branch';
  if (reason !== 'compared') return Object.freeze({ state: 'unknown' as const, reason, index, reference, distance: null });
  const delta = BigInt(index!.position) - BigInt(reference!.position);
  return Object.freeze({ state: delta < BigInt(0) ? 'observed-behind' as const : delta > BigInt(0) ? 'observed-ahead' as const : 'observed-aligned' as const,
    reason, index, reference, distance: (delta < BigInt(0) ? -delta : delta).toString() });
}
function failure(error: unknown) {
  return Object.freeze({ schemaVersion: 1 as const, executionKind,
    ...(error instanceof DiagnosticCapacityError ? { status: 'capacity' as const, reason: 'input-capacity' as const }
      : { status: 'invalid' as const, reason: 'invalid-input' as const }) });
}
function normalize(expected: ReturnType<typeof expectation>, observed: ReturnType<typeof observation>) {
  if (!sameSource(expected.binding, observed.binding) || expected.binding.queryKey !== observed.binding.queryKey ||
      expected.binding.requestId !== observed.binding.requestId) {
    return Object.freeze({ schemaVersion: 1 as const, executionKind, status: 'binding-mismatch' as const, reason: 'binding-mismatch' as const });
  }
  return Object.freeze({ schemaVersion: 1 as const, executionKind,
    status: observed.response.kind === 'complete' ? observed.response.rows!.length ? 'nonempty' as const : 'empty' as const : observed.response.kind,
    rowCount: observed.response.kind === 'complete' ? observed.response.rows!.length : null,
    binding: observed.binding, observedAtMs: observed.observedAtMs, progress: progress(observed.progress, expected.reference),
    finality: 'unknown' as const, capabilities: expected.capabilities, fixedView: observed.fixedView,
    providerSynced: observed.providerSynced, errorCodes: observed.response.errors });
}

/** Checks synthetic evidence only. It neither reads business data nor authorizes a caller. */
export function diagnoseSource(expectedInput: unknown, observedInput: unknown, inputLimits: unknown) {
  try {
    const limits = parseDiagnosticLimits(inputLimits);
    const data = record(copyDiagnosticJson({ expected: expectedInput, observed: observedInput }, limits), ['expected', 'observed'], 'diagnostic input');
    return normalize(expectation(data.expected), observation(data.observed, limits));
  } catch (error) { return failure(error); }
}
export type SourceDiagnostic = ReturnType<typeof diagnoseSource>;

function comparison(status: 'compatible' | 'conflict' | 'insufficient-evidence', reason: string) {
  return Object.freeze({ status, reason });
}

/** Revalidates both inputs independently. Compatibility is metadata-only, never row equality. */
export function compareSourceObservations(leftExpected: unknown, leftObserved: unknown,
  rightExpected: unknown, rightObserved: unknown, inputLimits: unknown) {
  try {
    const limits = parseDiagnosticLimits(inputLimits);
    const data = record(copyDiagnosticJson({ leftExpected, leftObserved, rightExpected, rightObserved }, limits),
      ['leftExpected', 'leftObserved', 'rightExpected', 'rightObserved'], 'diagnostic comparison');
    const left = normalize(expectation(data.leftExpected), observation(data.leftObserved, limits));
    const right = normalize(expectation(data.rightExpected), observation(data.rightObserved, limits));
    if (!('binding' in left) || !('binding' in right)) return comparison('conflict', 'binding-mismatch');
    if (!sameSource(left.binding, right.binding)) return comparison('conflict', 'source-mismatch');
    if (left.binding.queryKey !== right.binding.queryKey) return comparison('conflict', 'query-mismatch');
    const a = left.fixedView, b = right.fixedView;
    if (a?.state === 'invalidated' || b?.state === 'invalidated') return comparison('conflict', 'invalidated-reference');
    if (a && b) {
      if (a.domainId !== b.domainId || (a.position !== null && b.position !== null && a.position !== b.position) ||
          (a.branchId !== null && b.branchId !== null && a.branchId !== b.branchId)) return comparison('conflict', 'anchor-conflict');
      if (a.referenceId !== null && b.referenceId !== null && a.referenceId !== b.referenceId) return comparison('conflict', 'reference-mismatch');
    }
    if (![left.status, right.status].every(status => status === 'empty' || status === 'nonempty')) return comparison('insufficient-evidence', 'incomplete-observation');
    if (a?.state === 'unavailable' || b?.state === 'unavailable') return comparison('insufficient-evidence', 'reference-unavailable');
    const suppliedCapabilities = [left.capabilities.fixedReference, left.capabilities.historical, right.capabilities.fixedReference, right.capabilities.historical];
    if (suppliedCapabilities.includes('unsupported')) return comparison('insufficient-evidence', 'unsupported-capability');
    if (suppliedCapabilities.includes('unknown')) return comparison('insufficient-evidence', 'unknown-capability');
    if (!a?.referenceId || !b?.referenceId) return comparison('insufficient-evidence', 'missing-reference');
    return comparison('compatible', 'metadata-match');
  } catch (error) {
    return comparison('insufficient-evidence', error instanceof DiagnosticCapacityError ? 'input-capacity' : 'invalid-observation');
  }
}

/** One trusted in-memory callback, not a sandbox for callback or promise behavior. No transport or retry. */
export async function readSourceDiagnostics(expectedInput: unknown, read: () => Promise<unknown>, inputLimits: unknown) {
  let expected: ReturnType<typeof expectation>, limits: DiagnosticLimits;
  try {
    limits = parseDiagnosticLimits(inputLimits);
    expected = expectation(copyDiagnosticJson(expectedInput, limits));
    if (typeof read !== 'function') return invalid();
  } catch (error) { return failure(error); }
  let observed: unknown;
  try { observed = await read(); }
  catch { return Object.freeze({ schemaVersion: 1 as const, executionKind, status: 'unavailable' as const, reason: 'read-failed' as const }); }
  return diagnoseSource(expected, observed, limits);
}
