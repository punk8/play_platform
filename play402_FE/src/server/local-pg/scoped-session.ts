import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { assertScope } from '../../adapters/mock/values';
import { MemorySnapshotStore, parseSnapshotKey, type SnapshotKey, type SnapshotStore, type StoredSnapshot } from '../../adapters/mock/snapshot-store';
import { LocalStorageError } from './errors';

/** Short-lived synchronous workspace inside one asynchronous PostgreSQL transaction. */
export class ScopedSnapshotSession implements SnapshotStore {
  readonly #scope: ScenarioScope;
  readonly #memory: MemorySnapshotStore;
  #closed = false;
  constructor(scope: ScenarioScope, records: readonly unknown[]) {
    this.#scope = parseScenarioScope(scope);
    this.#memory = new MemorySnapshotStore(records);
    for (const raw of records as readonly StoredSnapshot[]) assertScope(this.#scope, raw.key.scope);
  }
  #key(input: SnapshotKey): SnapshotKey {
    this.#active();
    const key = parseSnapshotKey(input);
    assertScope(this.#scope, key.scope);
    return key;
  }
  #active(): void { if (this.#closed) throw new LocalStorageError('SESSION_CLOSED', 'Transaction workspace has closed.'); }
  load(key: SnapshotKey) { return this.#memory.load(this.#key(key)); }
  compareAndSwap(key: SnapshotKey, expectedRevision: number | null, value: unknown) {
    return this.#memory.compareAndSwap(this.#key(key), expectedRevision, value);
  }
  entries(): readonly StoredSnapshot[] { this.#active(); return this.#memory.checkpoints(this.#scope); }
  close(): void { this.#closed = true; }
}
