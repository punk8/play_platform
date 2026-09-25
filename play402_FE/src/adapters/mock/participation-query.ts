import { randomUUID } from 'node:crypto';
import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { virtualAccount } from '../../modules/foundation/references';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { assertScope, captureJson } from './values';
import { MockStateError } from './snapshot-store';
import { MockQueryError } from './query-errors';
import { isVerifiedParticipationReadView, type ParticipationReadView } from './participation-read-model';

function positive(input: unknown, field: string) { const value = revision(input, field); return value > 0 ? value : invalid(field); }
export function parseParticipationViewer(input: unknown, scope: ScenarioScope) {
  const data = record(input, ['kind', 'scope', 'accountId'], 'participation viewer');
  if (data.kind !== 'virtual-account') invalid('viewer kind');
  const viewer = virtualAccount(parseScenarioScope(data.scope), data.accountId);
  assertScope(scope, viewer.scope);
  return viewer;
}
function parseRequest(input: unknown, maxPageSize: number) {
  const data = record(captureJson(input).value, ['requestId', 'scope', 'viewer', 'sort', 'pageSize', 'cursor'], 'participation query');
  const scope = parseScenarioScope(data.scope), viewer = parseParticipationViewer(data.viewer, scope);
  if (data.sort !== 'source-asc' && data.sort !== 'source-desc') invalid('participation order');
  const pageSize = positive(data.pageSize, 'pageSize');
  if (pageSize > maxPageSize) invalid('pageSize');
  return Object.freeze({ requestId: identifier(data.requestId, 'requestId'), scope, viewer, sort: data.sort, pageSize,
    cursor: data.cursor === null ? null : identifier(data.cursor, 'cursor') });
}
type Request = ReturnType<typeof parseRequest>;
function identity({ scope, viewer, sort, pageSize }: Request) { return Object.freeze({ scope, viewer, sort, pageSize }); }
type Cached = {
  query: ReturnType<typeof identity>; binding: string; rows: ParticipationReadView['data']['entries'];
  snapshot: Readonly<{ snapshotId: string; scope: ScenarioScope; projectionVersion: ParticipationReadView['projectionVersion'];
    projectionRevision: number; checkpoint: ParticipationReadView['checkpoint']; syncAtCapture: ParticipationReadView['freshness'];
    consistency: 'fixed-snapshot'; freshness: 'not-rechecked'; executionKind: 'simulated-participation' }>;
  cursors: Map<number, string>;
};
export interface ParticipationReadSource { read(): Promise<ParticipationReadView | null> }

/** Account filtering for trusted local tests; no HTTP, login, automatic sync or durable pagination cache. */
export class MemoryParticipationQuery {
  readonly #scope: ScenarioScope;
  readonly #maxSnapshots: number;
  readonly #maxPageSize: number;
  readonly #snapshots = new Map<string, Cached>();
  readonly #cursors = new Map<string, { snapshotId: string; offset: number }>();
  constructor(private readonly source: ParticipationReadSource, scope: ScenarioScope, limits: unknown) {
    this.#scope = parseScenarioScope(scope);
    const data = record(captureJson(limits).value, ['maxSnapshots', 'maxPageSize'], 'participation query limits');
    this.#maxSnapshots = positive(data.maxSnapshots, 'maxSnapshots');
    this.#maxPageSize = positive(data.maxPageSize, 'maxPageSize');
  }
  #request(current: ScenarioScope, input: unknown) {
    assertScope(this.#scope, parseScenarioScope(current));
    const request = parseRequest(input, this.#maxPageSize);
    assertScope(this.#scope, request.scope);
    return request;
  }
  #resolve(request: Request) {
    if (request.cursor === null) invalid('continuation cursor');
    const position = this.#cursors.get(request.cursor);
    const cached = position && this.#snapshots.get(position.snapshotId);
    if (!position || !cached) throw new MockQueryError('CURSOR_UNAVAILABLE');
    if (captureJson(identity(request)).canonical !== cached.binding) throw new MockQueryError('QUERY_MISMATCH');
    return { cached, offset: position.offset };
  }
  #token(cached: Cached, offset: number) {
    let cursor = cached.cursors.get(offset);
    if (!cursor) {
      cursor = 'participation-page-' + randomUUID();
      cached.cursors.set(offset, cursor);
      this.#cursors.set(cursor, { snapshotId: cached.snapshot.snapshotId, offset });
    }
    return cursor;
  }
  #page(cached: Cached, offset: number, requestId: string) {
    const end = Math.min(offset + cached.query.pageSize, cached.rows.length);
    return Object.freeze({ schemaVersion: 1 as const, requestId, query: cached.query, snapshot: cached.snapshot,
      items: Object.freeze(cached.rows.slice(offset, end)),
      page: Object.freeze({ offset, total: cached.rows.length, cursor: this.#token(cached, offset),
        nextCursor: end < cached.rows.length ? this.#token(cached, end) : null }) });
  }
  async read(current: ScenarioScope, input: unknown) {
    const request = this.#request(current, input);
    if (request.cursor !== null) { const found = this.#resolve(request); return this.#page(found.cached, found.offset, request.requestId); }
    if (this.#snapshots.size >= this.#maxSnapshots) throw new MockQueryError('QUERY_CAPACITY_EXCEEDED');
    let source: unknown;
    try { source = await this.source.read(); } catch { throw new MockQueryError('SOURCE_UNAVAILABLE'); }
    if (source === null) throw new MockQueryError('SOURCE_NOT_READY');
    if (!isVerifiedParticipationReadView(source)) throw new MockQueryError('SOURCE_INVALID');
    assertScope(this.#scope, source.scope);
    if (!source.data.accounts.some(account => account.accountId === request.viewer.accountId)) {
      throw new MockStateError('NOT_FOUND', 'Participation account is not registered.');
    }
    const rows = source.data.entries.filter(entry => entry.accountId === request.viewer.accountId);
    if (request.sort === 'source-desc') rows.reverse();
    const query = identity(request);
    const cached: Cached = { query, binding: captureJson(query).canonical, rows: Object.freeze(rows), cursors: new Map(),
      snapshot: Object.freeze({ snapshotId: 'participation-query-' + randomUUID(), scope: source.scope,
        projectionVersion: source.projectionVersion, projectionRevision: source.revision, checkpoint: source.checkpoint,
        syncAtCapture: source.freshness, consistency: 'fixed-snapshot', freshness: 'not-rechecked', executionKind: 'simulated-participation' }) };
    // Async readers can race for the last slot. Do not evict existing snapshots or overfill the bound.
    if (this.#snapshots.size >= this.#maxSnapshots) throw new MockQueryError('QUERY_CAPACITY_EXCEEDED');
    this.#snapshots.set(cached.snapshot.snapshotId, cached);
    return this.#page(cached, 0, request.requestId);
  }
  release(current: ScenarioScope, input: unknown) {
    const request = this.#request(current, input), { cached } = this.#resolve(request);
    for (const cursor of cached.cursors.values()) this.#cursors.delete(cursor);
    this.#snapshots.delete(cached.snapshot.snapshotId);
  }
}
