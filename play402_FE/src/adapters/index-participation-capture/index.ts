import { validateParticipationPages } from '../index-participation-pages/index';
import { copyDiagnosticJson, parseDiagnosticLimits, DiagnosticCapacityError,
  type DiagnosticLimits, type JsonValue } from '../index-source-diagnostics/values';

const executionKind = 'simulated-participation-capture' as const;
const format = 'play402-participation-capture';
const representationCaps = Object.freeze({ maxBytes: 65536, maxNodes: 10000, maxDepth: 16, maxRows: 10000 });
type FailureStatus = 'invalid' | 'capacity' | 'binding-mismatch' | 'history-rejected';

class CaptureFailure extends Error {
  constructor(readonly status: FailureStatus, readonly reason: string) { super('Participation capture failed.'); }
}
function fail(status: FailureStatus, reason: string): never { throw new CaptureFailure(status, reason); }
function failure(error: unknown) {
  const status: FailureStatus = error instanceof DiagnosticCapacityError ? 'capacity'
    : error instanceof CaptureFailure ? error.status : 'invalid';
  const reason = error instanceof DiagnosticCapacityError ? 'input-capacity'
    : error instanceof CaptureFailure ? error.reason : 'invalid-input';
  return Object.freeze({ schemaVersion: 1 as const, executionKind, status, reason });
}

// Called only on bounded detached data or the result of parsing a bounded string.
function fields(input: unknown, names: readonly string[]) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('invalid', 'invalid-input');
  const keys = Object.keys(input);
  if (keys.length !== names.length || keys.some(key => !names.includes(key))) return fail('invalid', 'invalid-input');
  return input as Record<string, unknown>;
}

function historyLimits(input: unknown) {
  const data = fields(copyDiagnosticJson(input, representationCaps),
    ['maxBytes', 'maxNodes', 'maxDepth', 'maxRows', 'maxPages', 'maxRowsPerPage']);
  const base = parseDiagnosticLimits({ maxBytes: data.maxBytes, maxNodes: data.maxNodes,
    maxDepth: data.maxDepth, maxRows: data.maxRows });
  function count(input: unknown) {
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input <= 0) return fail('invalid', 'invalid-limits');
    if (input > 10000) return fail('capacity', 'input-capacity');
    return input;
  }
  return Object.freeze({ ...base, maxPages: count(data.maxPages), maxRowsPerPage: count(data.maxRowsPerPage) });
}
type Limits = ReturnType<typeof historyLimits>;

function encodedLimit(input: unknown) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input <= 0) return fail('invalid', 'invalid-encoded-limit');
  if (input > 131072) return fail('capacity', 'encoded-capacity');
  return input;
}
function checkEncoded(input: unknown, maxBytes: number): string {
  if (typeof input !== 'string') return fail('invalid', 'invalid-encoding');
  // Check a cheap lower bound before allocating the UTF-8 representation or parsing JSON.
  if (input.length > maxBytes || new TextEncoder().encode(input).byteLength > maxBytes) {
    return fail('capacity', 'encoded-capacity');
  }
  return input;
}

type Content = Readonly<{ expected: JsonValue; packet: JsonValue }>;
function captureContent(input: unknown, limits: DiagnosticLimits): Content {
  const copied = copyDiagnosticJson(input, { maxBytes: limits.maxBytes, maxNodes: limits.maxNodes,
    maxDepth: limits.maxDepth, maxRows: limits.maxRows });
  fields(copied, ['expected', 'packet']);
  return copied as Content;
}
function canonical(content: Content) {
  return JSON.stringify({ format, schemaVersion: 1, content });
}
function checked(expected: unknown, packet: unknown, limits: Limits) {
  const result = validateParticipationPages(expected, packet, limits);
  if (result.status === 'capacity') return fail('capacity', 'input-capacity');
  if (result.status !== 'checked') return fail('history-rejected', 'history-check-failed');
  return result;
}

/** Serialize only complete structural evidence; this creates no storage or authorization. */
export function encodeParticipationCapture(expected: unknown, packet: unknown, inputLimits: unknown,
  maxEncodedBytes: unknown) {
  try {
    const maxBytes = encodedLimit(maxEncodedBytes), limits = historyLimits(inputLimits);
    const content = captureContent({ expected, packet }, limits);
    checked(content.expected, content.packet, limits);
    const encoded = checkEncoded(canonical(content), maxBytes);
    return Object.freeze({ schemaVersion: 1 as const, executionKind, status: 'encoded' as const, encoded });
  } catch (error) { return failure(error); }
}

/** Restore against an independent complete expectation, never one trusted merely because it was saved. */
export function restoreParticipationCapture(expected: unknown, encodedInput: unknown, inputLimits: unknown,
  maxEncodedBytes: unknown) {
  try {
    const maxBytes = encodedLimit(maxEncodedBytes), encoded = checkEncoded(encodedInput, maxBytes);
    const limits = historyLimits(inputLimits);
    const envelope = fields(JSON.parse(encoded), ['format', 'schemaVersion', 'content']);
    if (envelope.format !== format || envelope.schemaVersion !== 1) return fail('invalid', 'invalid-encoding');
    const content = captureContent(envelope.content, limits);
    if (canonical(content) !== encoded) return fail('invalid', 'noncanonical-encoding');
    // The independent expectation has its own bounded copy; it is not charged twice to the saved core.
    const trusted = copyDiagnosticJson(expected, { maxBytes: limits.maxBytes, maxNodes: limits.maxNodes,
      maxDepth: limits.maxDepth, maxRows: limits.maxRows });
    if (JSON.stringify(trusted) !== JSON.stringify(content.expected)) return fail('binding-mismatch', 'expected-mismatch');
    const result = checked(trusted, content.packet, limits);
    return Object.freeze({ schemaVersion: 1 as const, executionKind, status: 'restored' as const, result });
  } catch (error) { return failure(error); }
}

export type ParticipationCaptureEncoding = ReturnType<typeof encodeParticipationCapture>;
export type ParticipationCaptureRestoration = ReturnType<typeof restoreParticipationCapture>;
