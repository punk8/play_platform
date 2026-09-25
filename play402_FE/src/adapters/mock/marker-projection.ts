import { type ScenarioScope } from '../../modules/foundation/context';
import { identifier, record, revision } from '../../modules/foundation/validation';
import { MemoryBlockArchive, type BlockAnchor } from './block-archive';
import { arrayValues, captureJson } from './values';
import { loadSnapshot, MockStateError, parseSnapshotKey, type SnapshotKey, type SnapshotStore } from './snapshot-store';

type MarkerRow = Readonly<{ eventId: string; blockHash: string; marker: string }>;
type Audit = Readonly<{
  requestId: string; expectedRevision: number | null; fromHead: string; toHead: string;
  commonAncestor: string; detached: readonly string[]; attached: readonly string[];
}>;
export type MarkerState = Readonly<{
  schemaVersion: 1; projectionVersion: 'test-markers-v1'; scope: ScenarioScope; anchor: BlockAnchor;
  cursor: BlockAnchor; rows: readonly MarkerRow[]; appliedEventIds: readonly string[]; audit: readonly Audit[];
}>;
type ProjectionView = Readonly<{ revision: number; state: MarkerState }>;

/** No-funds marker reducer. Rebuilds a small fixture path; never mutates the source archive. */
export class MarkerProjection {
  readonly #store: SnapshotStore;
  readonly #source: MemoryBlockArchive;
  readonly #key: SnapshotKey;
  constructor(store: SnapshotStore, source: MemoryBlockArchive, projectionId: string) {
    this.#store = store;
    this.#source = source;
    this.#key = parseSnapshotKey({ scope: source.scope, namespace: 'projection', recordId: projectionId });
  }

  #derive(head: string): Pick<MarkerState, 'cursor' | 'rows' | 'appliedEventIds'> {
    const path = this.#source.pathTo(head);
    const rows: MarkerRow[] = [];
    for (const block of path) {
      for (const event of block.events) {
        if (event.eventType !== 'test.marker-recorded' || event.payloadVersion !== 1) throw new MockStateError('UNSUPPORTED_EVENT', 'No projection handler for this event.');
        const payload = record(event.payload, ['marker'], 'marker payload');
        rows.push(Object.freeze({ eventId: event.eventId, blockHash: block.blockHash, marker: identifier(payload.marker, 'marker') }));
      }
    }
    const tail = path[path.length - 1] ?? this.#source.anchor;
    return {
      cursor: Object.freeze({ blockHash: tail.blockHash, blockNumber: tail.blockNumber }), rows: Object.freeze(rows),
      appliedEventIds: Object.freeze(rows.map((row) => row.eventId)),
    };
  }

  #audit(requestId: string, expectedRevision: number | null, fromHead: string, toHead: string): Audit {
    const oldPath = this.#source.pathTo(fromHead).map((block) => block.blockHash);
    const newPath = this.#source.pathTo(toHead).map((block) => block.blockHash);
    let shared = 0;
    while (shared < oldPath.length && shared < newPath.length && oldPath[shared] === newPath[shared]) shared++;
    return Object.freeze({
      requestId, expectedRevision, fromHead, toHead,
      commonAncestor: shared === 0 ? this.#source.anchor.blockHash : oldPath[shared - 1],
      detached: Object.freeze(oldPath.slice(shared).reverse()), attached: Object.freeze(newPath.slice(shared)),
    });
  }

  #state(head: string, audit: readonly Audit[]): MarkerState {
    return Object.freeze({
      schemaVersion: 1, projectionVersion: 'test-markers-v1', scope: this.#source.scope,
      anchor: this.#source.anchor, ...this.#derive(head), audit: Object.freeze([...audit]),
    });
  }

  read(): ProjectionView | null {
    const saved = loadSnapshot(this.#store, this.#key);
    if (!saved) return null;
    const data = record(saved.value, ['schemaVersion', 'projectionVersion', 'scope', 'anchor', 'cursor', 'rows', 'appliedEventIds', 'audit'], 'projection snapshot');
    if (data.schemaVersion !== 1 || data.projectionVersion !== 'test-markers-v1') throw new MockStateError('CHECKPOINT_INVALID', 'Unsupported projection schema or reducer.');
    let head = this.#source.anchor.blockHash;
    const seen = new Set<string>();
    const audit = arrayValues(data.audit).map((raw, index) => {
      const row = record(raw, ['requestId', 'expectedRevision', 'fromHead', 'toHead', 'commonAncestor', 'detached', 'attached'], 'projection audit');
      const requestId = identifier(row.requestId, 'requestId');
      if (seen.has(requestId)) throw new MockStateError('CHECKPOINT_INVALID', 'Duplicate projection request.');
      seen.add(requestId);
      const expected = this.#audit(requestId, index === 0 ? null : index - 1, head, identifier(row.toHead, 'toHead'));
      if (captureJson(raw).canonical !== captureJson(expected).canonical) throw new MockStateError('CHECKPOINT_INVALID', 'Projection branch audit is inconsistent.');
      // A former head must have been reducible too, including detached branches.
      this.#derive(expected.toHead);
      head = expected.toHead;
      return expected;
    });
    if (audit.length === 0 || saved.revision !== audit.length - 1) throw new MockStateError('CHECKPOINT_INVALID', 'Projection revision is inconsistent.');
    const expected = this.#state(head, audit);
    if (captureJson(expected).canonical !== captureJson(data).canonical) throw new MockStateError('CHECKPOINT_INVALID', 'Projection differs from its source history.');
    return Object.freeze({ revision: saved.revision, state: expected });
  }

  sync(input: unknown): ProjectionView {
    const data = record(input, ['requestId', 'targetHead', 'expectedRevision'], 'projection command');
    const requestId = identifier(data.requestId, 'requestId');
    const targetHead = identifier(data.targetHead, 'targetHead');
    const expectedRevision = data.expectedRevision === null ? null : revision(data.expectedRevision, 'expectedRevision');
    const current = this.read();
    const previous = current?.state.audit.find((row) => row.requestId === requestId);
    if (previous) {
      if (previous.toHead !== targetHead || previous.expectedRevision !== expectedRevision) throw new MockStateError('COMMAND_CONFLICT', 'Projection request identifier has different parameters.');
      return current!;
    }
    if ((current?.revision ?? null) !== expectedRevision) throw new MockStateError('STALE_SNAPSHOT', 'Projection version has changed.');
    const entry = this.#audit(requestId, expectedRevision, current?.state.cursor.blockHash ?? this.#source.anchor.blockHash, targetHead);
    const state = this.#state(targetHead, [...(current?.state.audit ?? []), entry]);
    const saved = this.#store.compareAndSwap(this.#key, expectedRevision, state);
    return Object.freeze({ revision: saved.revision, state });
  }
}
