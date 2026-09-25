import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { identifier, record, revision } from '../../modules/foundation/validation';
import { arrayValues, captureJson, type JsonValue } from './values';

export class MockStateError extends Error {
  constructor(public readonly code: 'STALE_SNAPSHOT' | 'COMMIT_INTERRUPTED' | 'CHECKPOINT_INVALID' | 'NOT_FOUND' | 'COMMAND_CONFLICT' | 'SOURCE_MISSING' | 'SOURCE_CONFLICT' | 'INVALID_BLOCK' | 'UNSUPPORTED_EVENT', message: string) {
    super(message);
    this.name = 'MockStateError';
  }
}

export type SnapshotKey = Readonly<{ scope: ScenarioScope; namespace: string; recordId: string }>;
export type StoredSnapshot = Readonly<{ schemaVersion: 1; key: SnapshotKey; revision: number; value: JsonValue; digest: string }>;

/** Synchronous reference contract, not a selected production SQL schema/driver. */
export interface SnapshotStore {
  load(key: SnapshotKey): StoredSnapshot | null;
  compareAndSwap(key: SnapshotKey, expectedRevision: number | null, value: unknown): StoredSnapshot;
}

export function parseSnapshotKey(input: unknown): SnapshotKey {
  const data = record(input, ['scope', 'namespace', 'recordId'], 'snapshot key');
  return Object.freeze({ scope: parseScenarioScope(data.scope), namespace: identifier(data.namespace, 'namespace'), recordId: identifier(data.recordId, 'recordId') });
}

export function snapshotKeyId(input: SnapshotKey): string {
  const key = parseSnapshotKey(input);
  return JSON.stringify([scenarioKey(key.scope), key.namespace, key.recordId]);
}

function snapshot(key: SnapshotKey, version: number, value: unknown): StoredSnapshot {
  const payload = captureJson(value);
  const digest = captureJson({ schemaVersion: 1, key, revision: version, valueDigest: payload.digest }).digest;
  return Object.freeze({ schemaVersion: 1, key, revision: version, value: payload.value, digest });
}

/** Detects corruption, not malicious re-signing or whether this is the latest backup. */
export function parseSnapshot(input: unknown): StoredSnapshot {
  const data = record(input, ['schemaVersion', 'key', 'revision', 'value', 'digest'], 'snapshot');
  if (data.schemaVersion !== 1) throw new MockStateError('CHECKPOINT_INVALID', 'Unsupported snapshot schema.');
  const parsed = snapshot(parseSnapshotKey(data.key), revision(data.revision, 'snapshot revision'), data.value);
  if (parsed.digest !== data.digest) throw new MockStateError('CHECKPOINT_INVALID', 'Snapshot checksum does not match its contents.');
  return parsed;
}

export function loadSnapshot(store: SnapshotStore, key: SnapshotKey): StoredSnapshot | null {
  const value = store.load(key); // Never convert a storage failure into absence.
  if (value === null) return null;
  const parsed = parseSnapshot(value);
  if (snapshotKeyId(parsed.key) !== snapshotKeyId(key)) throw new MockStateError('CHECKPOINT_INVALID', 'Storage returned a different snapshot key.');
  return parsed;
}

/** Test-only, in-memory adapter. Constructing from checkpoints never overwrites a live store. */
export class MemorySnapshotStore implements SnapshotStore {
  readonly #records = new Map<string, StoredSnapshot>();
  #interrupt = false;

  constructor(checkpoints: readonly unknown[] = []) {
    for (const raw of arrayValues(checkpoints)) {
      const parsed = parseSnapshot(raw);
      const id = snapshotKeyId(parsed.key);
      if (this.#records.has(id)) throw new MockStateError('CHECKPOINT_INVALID', 'Duplicate snapshot key.');
      this.#records.set(id, parsed);
    }
  }

  load(key: SnapshotKey): StoredSnapshot | null { return this.#records.get(snapshotKeyId(key)) ?? null; }

  compareAndSwap(input: SnapshotKey, expectedRevision: number | null, value: unknown): StoredSnapshot {
    const key = parseSnapshotKey(input);
    if (expectedRevision !== null) revision(expectedRevision, 'expected revision');
    const id = snapshotKeyId(key);
    const current = this.#records.get(id);
    if ((current?.revision ?? null) !== expectedRevision) throw new MockStateError('STALE_SNAPSHOT', 'Snapshot changed before commit.');
    const nextRevision = current ? revision(current.revision + 1, 'next revision') : 0;
    const next = snapshot(key, nextRevision, value);
    if (this.#interrupt) {
      this.#interrupt = false;
      throw new MockStateError('COMMIT_INTERRUPTED', 'Injected interruption before snapshot commit.');
    }
    this.#records.set(id, next);
    return next;
  }

  interruptNextCommit(): void { this.#interrupt = true; }

  checkpoints(scope: ScenarioScope): readonly StoredSnapshot[] {
    const id = scenarioKey(scope);
    return Object.freeze([...this.#records.values()].filter((entry) => scenarioKey(entry.key.scope) === id));
  }
}
