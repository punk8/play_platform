import { identifier, invalid } from '../../modules/foundation/validation';

const messages = Object.freeze({
  INVALID_INPUT: 'Invalid query input.',
  CONTEXT_MISMATCH: 'Query context does not match the current scenario.',
  QUERY_MISMATCH: 'Cursor belongs to a different query.',
  CURSOR_UNAVAILABLE: 'Query snapshot is unavailable. Start a new query.',
  SOURCE_NOT_READY: 'The projection has not been initialized.',
  SOURCE_UNAVAILABLE: 'The query source is temporarily unavailable.',
  SOURCE_INVALID: 'The query source could not be validated.',
  QUERY_CAPACITY_EXCEEDED: 'Query cache is full. Release a completed query first.',
  INTERNAL_ERROR: 'The query could not be completed.',
});
export type QueryErrorCode = keyof typeof messages;
const knownErrors = new WeakMap<object, QueryErrorCode>();

/** Internal errors only; these are not HTTP status or authorization decisions. */
export class MockQueryError extends Error {
  readonly code: QueryErrorCode;
  constructor(code: QueryErrorCode) {
    if (typeof code !== 'string' || !Object.hasOwn(messages, code)) invalid('query error code');
    super(messages[code]);
    this.name = 'MockQueryError';
    this.code = code;
    knownErrors.set(this, code);
  }
}

/** Fixed messages only: never copy arbitrary error messages, stacks or supplied codes. */
export function queryFailure(requestId: unknown, error: unknown): Readonly<{
  schemaVersion: 1; requestId: string | null; error: Readonly<{ code: QueryErrorCode; message: string }>;
}> {
  let correlation: string | null = null;
  try { correlation = identifier(requestId, 'requestId'); } catch { /* Invalid IDs are not echoed. */ }
  let code: QueryErrorCode = 'INTERNAL_ERROR';
  if (typeof error === 'object' && error !== null) {
    const known = knownErrors.get(error);
    if (known) code = known;
    // The test/runtime loaders can instantiate the foundation module more than once.
    // Accept only Error instances with own data descriptors and two safe failure codes.
    else if (error instanceof Error && Object.getOwnPropertyDescriptor(error, 'name')?.value === 'FoundationError') {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      const value = descriptor && 'value' in descriptor ? descriptor.value : undefined;
      if (value === 'INVALID_INPUT' || value === 'CONTEXT_MISMATCH') code = value;
    }
  }
  return Object.freeze({ schemaVersion: 1, requestId: correlation, error: Object.freeze({ code, message: messages[code] }) });
}
