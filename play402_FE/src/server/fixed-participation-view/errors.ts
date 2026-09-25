export type FailureStatus = 'invalid' | 'capacity' | 'binding-mismatch' | 'history-rejected' |
  'unauthorized' | 'stale' | 'conflict' | 'closed' | 'storage-failure' | 'outcome-unknown';

const failures = new WeakMap<object, Readonly<{ status: FailureStatus; reason: string }>>();

export function fail(status: FailureStatus, reason: string): never {
  const error = new Error('Fixed participation view operation failed.');
  failures.set(error, Object.freeze({ status, reason }));
  throw error;
}

/** Never reflect on an arbitrary exception, including a proxy thrown by trusted work. */
export function failureInfo(error: unknown) {
  return typeof error === 'object' && error !== null ? failures.get(error) : undefined;
}

export function safeStorageError(error: unknown): never {
  const known = failureInfo(error);
  return known ? fail(known.status, known.reason) : fail('storage-failure', 'transaction-failed');
}

export function response<const T extends object>(value: T) {
  return Object.freeze({ schemaVersion: 1 as const,
    executionKind: 'simulated-fixed-participation-view' as const, ...value });
}

export function failureResponse(error: unknown) {
  const known = failureInfo(error) ?? { status: 'invalid' as const, reason: 'invalid-input' };
  return response(known);
}
