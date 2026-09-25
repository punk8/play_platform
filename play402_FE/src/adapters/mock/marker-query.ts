import { randomUUID } from 'node:crypto';
import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { parseAtoms } from '../../modules/foundation/money';
import { virtualAccount, type VirtualAccountRef } from '../../modules/foundation/references';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { type BlockAnchor } from './block-archive';
import { MockQueryError } from './query-errors';
import { arrayValues, assertScope, captureJson } from './values';

type MarkerRow = Readonly<{ eventId: string; blockHash: string; marker: string }>;
type QueryIdentity = Readonly<{
  scope: ScenarioScope; viewer: VirtualAccountRef; filter: Readonly<{ marker: string | null; blockHash: string | null }>;
  sort: 'source-asc' | 'source-desc'; pageSize: number;
}>;
type Request = Readonly<QueryIdentity & { requestId: string; cursor: string | null }>;
type SnapshotInfo = Readonly<{
  snapshotId: string; sourceKind: 'local-mock'; executionKind: 'no-funds-test';
  projectionVersion: 'test-markers-v1'; projectionRevision: number; projectionCursor: BlockAnchor;
  observedAtMs: number; consistency: 'fixed-snapshot'; freshness: 'not-rechecked';
}>;
export type MarkerQueryPage = Readonly<{
  schemaVersion: 1; requestId: string; query: QueryIdentity; snapshot: SnapshotInfo; items: readonly MarkerRow[];
  page: Readonly<{ offset: number; total: number; cursor: string; nextCursor: string | null }>;
}>;
/** Supply a trusted MarkerProjection reader; not a client-provided event or account source. */
export interface MarkerReadSource { read(): unknown }
type Cached = { binding: string; query: QueryIdentity; info: SnapshotInfo; rows: readonly MarkerRow[]; cursors: Map<number, string> };

function positive(value: unknown, field: string): number {
  const parsed = revision(value, field);
  return parsed > 0 ? parsed : invalid(field);
}

function parseRequest(value: unknown, maxPageSize: number): Request {
  const data = record(value, ['requestId', 'scope', 'viewer', 'filter', 'sort', 'pageSize', 'cursor'], 'marker query');
  const scope = parseScenarioScope(data.scope);
  const viewer = record(data.viewer, ['kind', 'scope', 'accountId'], 'query viewer');
  if (viewer.kind !== 'virtual-account') return invalid('query viewer');
  const account = virtualAccount(parseScenarioScope(viewer.scope), viewer.accountId);
  assertScope(scope, account.scope);
  const filter = record(data.filter, ['marker', 'blockHash'], 'marker filter');
  const sort = data.sort;
  if (sort !== 'source-asc' && sort !== 'source-desc') return invalid('query sort');
  const pageSize = positive(data.pageSize, 'pageSize');
  if (pageSize > maxPageSize) return invalid('pageSize');
  return Object.freeze({
    requestId: identifier(data.requestId, 'requestId'), scope, viewer: account, sort, pageSize,
    cursor: data.cursor === null ? null : identifier(data.cursor, 'cursor'),
    filter: Object.freeze({
      marker: filter.marker === null ? null : identifier(filter.marker, 'marker filter'),
      blockHash: filter.blockHash === null ? null : identifier(filter.blockHash, 'block filter'),
    }),
  });
}

function identity(request: Request): QueryIdentity {
  return Object.freeze({ scope: request.scope, viewer: request.viewer, filter: request.filter, sort: request.sort, pageSize: request.pageSize });
}

/** Source validates history; this read adapter also validates/copies the returned query representation. */
function projectionData(raw: unknown, scope: ScenarioScope): { version: number; cursor: BlockAnchor; rows: readonly MarkerRow[] } {
  const view = record(raw, ['revision', 'state'], 'projection view');
  const version = revision(view.revision, 'projection revision');
  // Validate the state separately: wrapper metadata must not consume its JSON size budget.
  const data = record(captureJson(view.state).value, ['schemaVersion', 'projectionVersion', 'scope', 'anchor', 'cursor', 'rows', 'appliedEventIds', 'audit'], 'projection state');
  if (data.schemaVersion !== 1 || data.projectionVersion !== 'test-markers-v1') return invalid('projection version');
  assertScope(scope, parseScenarioScope(data.scope));
  const cursor = record(data.cursor, ['blockHash', 'blockNumber'], 'projection cursor');
  const blockHash = identifier(cursor.blockHash, 'cursor blockHash');
  const blockNumber = parseAtoms(cursor.blockNumber).toString();
  const anchor = record(data.anchor, ['blockHash', 'blockNumber'], 'projection anchor');
  identifier(anchor.blockHash, 'anchor blockHash');
  if (BigInt(blockNumber) < parseAtoms(anchor.blockNumber)) return invalid('projection height');
  if (arrayValues(data.audit).length - 1 !== version) return invalid('projection audit revision');
  const rows = arrayValues(data.rows).map((raw) => {
    const row = record(raw, ['eventId', 'blockHash', 'marker'], 'marker row');
    return Object.freeze({ eventId: identifier(row.eventId, 'eventId'), blockHash: identifier(row.blockHash, 'row blockHash'), marker: identifier(row.marker, 'marker') });
  });
  const ids = arrayValues(data.appliedEventIds);
  if (new Set(rows.map((row) => row.eventId)).size !== rows.length || ids.length !== rows.length || ids.some((id, index) => id !== rows[index].eventId)) return invalid('projection event identities');
  return { version, cursor: Object.freeze({ blockHash, blockNumber }), rows: Object.freeze(rows) };
}

/** Fixed-snapshot, no-funds memory queries. No HTTP routes, live freshness checks or authentication. */
export class MemoryMarkerQuery {
  readonly #source: MarkerReadSource;
  readonly #scope: ScenarioScope;
  readonly #now: () => number;
  readonly #maxSnapshots: number;
  readonly #maxPageSize: number;
  readonly #snapshots = new Map<string, Cached>();
  readonly #cursors = new Map<string, { snapshotId: string; offset: number }>();

  constructor(source: MarkerReadSource, scope: ScenarioScope, limits: unknown, now: () => number) {
    const data = record(limits, ['maxSnapshots', 'maxPageSize'], 'query limits');
    this.#maxSnapshots = positive(data.maxSnapshots, 'maxSnapshots');
    this.#maxPageSize = positive(data.maxPageSize, 'maxPageSize');
    this.#source = source;
    this.#scope = parseScenarioScope(scope);
    this.#now = now; // Explicit caller-supplied virtual time; never falls back to Date.now().
  }

  #request(current: ScenarioScope, input: unknown): Request {
    assertScope(this.#scope, parseScenarioScope(current));
    const request = parseRequest(input, this.#maxPageSize);
    assertScope(this.#scope, request.scope);
    return request;
  }

  #resolve(request: Request): { cached: Cached; offset: number } {
    if (request.cursor === null) return invalid('continuation cursor');
    const position = this.#cursors.get(request.cursor);
    const cached = position && this.#snapshots.get(position.snapshotId);
    if (!position || !cached) throw new MockQueryError('CURSOR_UNAVAILABLE');
    if (captureJson(identity(request)).canonical !== cached.binding) throw new MockQueryError('QUERY_MISMATCH');
    return { cached, offset: position.offset };
  }

  #token(cached: Cached, offset: number): string {
    const known = cached.cursors.get(offset);
    if (known) return known;
    const token = `mock-page-${randomUUID()}`;
    cached.cursors.set(offset, token);
    this.#cursors.set(token, { snapshotId: cached.info.snapshotId, offset });
    return token;
  }

  #page(cached: Cached, offset: number, requestId: string): MarkerQueryPage {
    const end = Math.min(cached.rows.length, offset + cached.query.pageSize);
    return Object.freeze({
      schemaVersion: 1, requestId, query: cached.query, snapshot: cached.info,
      items: Object.freeze(cached.rows.slice(offset, end)),
      page: Object.freeze({
        offset, total: cached.rows.length, cursor: this.#token(cached, offset),
        nextCursor: end < cached.rows.length ? this.#token(cached, end) : null,
      }),
    });
  }

  /** current must come from trusted runtime state, never copied from the same request. */
  read(current: ScenarioScope, input: unknown): MarkerQueryPage {
    const request = this.#request(current, input);
    if (request.cursor !== null) {
      const { cached, offset } = this.#resolve(request);
      return this.#page(cached, offset, request.requestId);
    }
    if (this.#snapshots.size >= this.#maxSnapshots) throw new MockQueryError('QUERY_CAPACITY_EXCEEDED');
    let raw: unknown;
    try { raw = this.#source.read(); } catch { throw new MockQueryError('SOURCE_UNAVAILABLE'); }
    if (raw === null) throw new MockQueryError('SOURCE_NOT_READY');
    let data: ReturnType<typeof projectionData>;
    let observedAtMs: number;
    try {
      data = projectionData(raw, this.#scope);
      observedAtMs = revision(this.#now(), 'observation time');
    } catch { throw new MockQueryError('SOURCE_INVALID'); }
    const rows = data.rows.filter((row) =>
      (request.filter.marker === null || request.filter.marker === row.marker) &&
      (request.filter.blockHash === null || request.filter.blockHash === row.blockHash));
    if (request.sort === 'source-desc') rows.reverse();
    const query = identity(request);
    const cached: Cached = {
      query, binding: captureJson(query).canonical, rows: Object.freeze(rows), cursors: new Map(),
      info: Object.freeze({
        snapshotId: `mock-query-${randomUUID()}`, sourceKind: 'local-mock', executionKind: 'no-funds-test',
        projectionVersion: 'test-markers-v1', projectionRevision: data.version, projectionCursor: data.cursor,
        observedAtMs, consistency: 'fixed-snapshot', freshness: 'not-rechecked',
      }),
    };
    // A supplied source/clock may re-enter this instance; never exceed the explicit bound.
    if (this.#snapshots.size >= this.#maxSnapshots) throw new MockQueryError('QUERY_CAPACITY_EXCEEDED');
    this.#snapshots.set(cached.info.snapshotId, cached);
    return this.#page(cached, 0, request.requestId);
  }

  /** Drops only the matching read cache, not the source or stored projection. No automatic eviction. */
  release(current: ScenarioScope, input: unknown): void {
    const request = this.#request(current, input);
    const { cached } = this.#resolve(request);
    for (const cursor of cached.cursors.values()) this.#cursors.delete(cursor);
    this.#snapshots.delete(cached.info.snapshotId);
  }
}
