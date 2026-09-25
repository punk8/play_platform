import { parseScenarioScope, scenarioKey } from '../../modules/foundation/context';
import { parseAtoms } from '../../modules/foundation/money';
import { virtualAccount } from '../../modules/foundation/references';
import { FoundationError, identifier, invalid, record, revision } from '../../modules/foundation/validation';
import type { MarkerQueryPage } from '../mock/marker-query';
import type { QueryErrorCode } from '../mock/query-errors';

export type MarkerViewIdentity = MarkerQueryPage['query'];
export type MarkerViewRequest = Readonly<MarkerViewIdentity & { requestId: string; cursor: string | null }>;

/** Browser-safe representation checks, not authentication or a business read model. */
export function parseMarkerView(input: unknown): MarkerViewIdentity {
  const data = record(input, ['scope', 'viewer', 'filter', 'sort', 'pageSize'], 'marker view');
  const scope = parseScenarioScope(data.scope);
  const viewer = record(data.viewer, ['kind', 'scope', 'accountId'], 'view viewer');
  if (viewer.kind !== 'virtual-account') return invalid('view viewer');
  const account = virtualAccount(parseScenarioScope(viewer.scope), viewer.accountId);
  if (scenarioKey(scope) !== scenarioKey(account.scope)) throw new FoundationError('CONTEXT_MISMATCH', 'View account belongs to another scenario.');
  const filter = record(data.filter, ['marker', 'blockHash'], 'view filter');
  const pageSize = revision(data.pageSize, 'view pageSize');
  if (pageSize === 0 || (data.sort !== 'source-asc' && data.sort !== 'source-desc')) return invalid('view page or sort');
  return Object.freeze({
    scope, viewer: account, pageSize, sort: data.sort,
    filter: Object.freeze({
      marker: filter.marker === null ? null : identifier(filter.marker, 'marker filter'),
      blockHash: filter.blockHash === null ? null : identifier(filter.blockHash, 'block filter'),
    }),
  });
}

export function parseMarkerRequest(input: unknown): MarkerViewRequest {
  const data = record(input, ['requestId', 'scope', 'viewer', 'filter', 'sort', 'pageSize', 'cursor'], 'view request');
  const { requestId, cursor, ...view } = data;
  return Object.freeze({
    ...parseMarkerView(view), requestId: identifier(requestId, 'requestId'),
    cursor: cursor === null ? null : identifier(cursor, 'request cursor'),
  });
}

/** Stable view key, not a credential or a request-attempt identity. */
export function markerViewKey(input: unknown): string {
  const view = parseMarkerView(input);
  return JSON.stringify([scenarioKey(view.scope), view.viewer.accountId, view.filter.marker, view.filter.blockHash, view.sort, view.pageSize]);
}

function rows(input: unknown): readonly unknown[] {
  if (!Array.isArray(input) || input.length > 10000 || Reflect.ownKeys(input).length !== input.length + 1) return invalid('page rows');
  const output: unknown[] = [];
  for (let i = 0; i < input.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(input, String(i));
    if (!slot || !slot.enumerable || !('value' in slot)) return invalid('page row slot');
    output.push(slot.value);
  }
  return output;
}

function snapshot(input: unknown): MarkerQueryPage['snapshot'] {
  const data = record(input, ['snapshotId', 'sourceKind', 'executionKind', 'projectionVersion', 'projectionRevision', 'projectionCursor', 'observedAtMs', 'consistency', 'freshness'], 'view snapshot');
  if (data.sourceKind !== 'local-mock' || data.executionKind !== 'no-funds-test' || data.projectionVersion !== 'test-markers-v1' || data.consistency !== 'fixed-snapshot' || data.freshness !== 'not-rechecked') return invalid('view snapshot kind');
  const cursor = record(data.projectionCursor, ['blockHash', 'blockNumber'], 'source cursor');
  if (typeof cursor.blockNumber !== 'string' || cursor.blockNumber.length > 65536) return invalid('source block number');
  return Object.freeze({
    snapshotId: identifier(data.snapshotId, 'snapshotId'), sourceKind: 'local-mock', executionKind: 'no-funds-test',
    projectionVersion: 'test-markers-v1', projectionRevision: revision(data.projectionRevision, 'projection revision'),
    projectionCursor: Object.freeze({ blockHash: identifier(cursor.blockHash, 'source hash'), blockNumber: parseAtoms(cursor.blockNumber).toString() }),
    observedAtMs: revision(data.observedAtMs, 'observedAtMs'), consistency: 'fixed-snapshot', freshness: 'not-rechecked',
  });
}

/** Copy only the current no-funds query contract; never pass arbitrary response fields to a view. */
export function parseMarkerPage(input: unknown): MarkerQueryPage {
  const data = record(input, ['schemaVersion', 'requestId', 'query', 'snapshot', 'items', 'page'], 'marker response');
  if (data.schemaVersion !== 1) return invalid('response schema');
  const query = parseMarkerView(data.query);
  const items = rows(data.items).map((raw) => {
    const row = record(raw, ['eventId', 'blockHash', 'marker'], 'view marker');
    const parsed = Object.freeze({ eventId: identifier(row.eventId, 'eventId'), blockHash: identifier(row.blockHash, 'row blockHash'), marker: identifier(row.marker, 'marker') });
    if ((query.filter.marker !== null && query.filter.marker !== parsed.marker) || (query.filter.blockHash !== null && query.filter.blockHash !== parsed.blockHash)) return invalid('filtered row');
    return parsed;
  });
  if (new Set(items.map((row) => row.eventId)).size !== items.length) return invalid('duplicate page event');
  const page = record(data.page, ['offset', 'total', 'cursor', 'nextCursor'], 'page metadata');
  const offset = revision(page.offset, 'page offset');
  const total = revision(page.total, 'page total');
  const cursor = identifier(page.cursor, 'page cursor');
  const nextCursor = page.nextCursor === null ? null : identifier(page.nextCursor, 'next cursor');
  if (offset > total || (offset === total && total !== 0) || offset % query.pageSize !== 0 || items.length !== Math.min(query.pageSize, total - offset)) return invalid('page range');
  if ((offset + items.length < total) !== (nextCursor !== null) || nextCursor === cursor) return invalid('page continuation');
  return Object.freeze({
    schemaVersion: 1, requestId: identifier(data.requestId, 'response requestId'), query,
    snapshot: snapshot(data.snapshot), items: Object.freeze(items),
    page: Object.freeze({ offset, total, cursor, nextCursor }),
  });
}

const errorCodes: readonly QueryErrorCode[] = Object.freeze([
  'INVALID_INPUT', 'CONTEXT_MISMATCH', 'QUERY_MISMATCH', 'CURSOR_UNAVAILABLE', 'SOURCE_NOT_READY',
  'SOURCE_UNAVAILABLE', 'SOURCE_INVALID', 'QUERY_CAPACITY_EXCEEDED', 'INTERNAL_ERROR',
]);

export function parseMarkerFailure(input: unknown): Readonly<{ requestId: string; code: QueryErrorCode }> {
  const data = record(input, ['schemaVersion', 'requestId', 'error'], 'query failure');
  if (data.schemaVersion !== 1) return invalid('failure schema');
  const error = record(data.error, ['code', 'message'], 'query error');
  if (typeof error.code !== 'string' || !errorCodes.includes(error.code as QueryErrorCode) || typeof error.message !== 'string' || error.message.length > 1024) return invalid('query error code');
  // Only the code is used. The server's message is deliberately not handed to the view.
  return Object.freeze({ requestId: identifier(data.requestId, 'error requestId'), code: error.code as QueryErrorCode });
}
