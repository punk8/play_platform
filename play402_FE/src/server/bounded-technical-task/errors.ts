export type TaskFailureKind = 'rejected' | 'unavailable' | 'not-written' | 'outcome-unknown';
export type TaskFailureReason = 'binding-mismatch' | 'invalid-input' | 'invalid-state' |
  'capacity' | 'storage-unavailable' | 'storage-failure' | 'commit-unconfirmed';

const failures = new WeakMap<object, Readonly<{ kind: TaskFailureKind; reason: TaskFailureReason }>>();

export function fail(kind: TaskFailureKind, reason: TaskFailureReason): never {
  const error = new Error('Technical task operation failed.');
  failures.set(error, Object.freeze({ kind, reason }));
  throw error;
}

/** Weak identity lookup never reflects on arbitrary thrown objects or proxies. */
export function failureInfo(error: unknown) {
  return typeof error === 'object' && error !== null ? failures.get(error) : undefined;
}
