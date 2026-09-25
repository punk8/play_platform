import { parseScenarioScope, scenarioKey } from '../../modules/foundation/context';
import { localRound, parseSimulatedAsset, virtualAccount } from '../../modules/foundation/references';
import { parseAtoms, parseTicketCount } from '../../modules/foundation/money';
import { identifier, record, revision } from '../../modules/foundation/validation';
import { diagnoseSource, compareSourceObservations, type SourceDiagnostic } from '../index-source-diagnostics/index';
import { copyDiagnosticJson, parseDiagnosticLimits, DiagnosticCapacityError } from '../index-source-diagnostics/values';

const executionKind = 'simulated-participation-history' as const;
const representationCaps = Object.freeze({ maxBytes: 65536, maxNodes: 10000, maxDepth: 16, maxRows: 10000 });
type FailureStatus = 'invalid' | 'capacity' | 'binding-mismatch' | 'source-error' | 'conflict' |
  'insufficient-evidence' | 'invalid-row' | 'invalid-page-chain';
class PageFailure extends Error {
  constructor(readonly status: FailureStatus, readonly reason: string) { super('Participation packet check failed.'); }
}
function fail(status: FailureStatus, reason: string): never { throw new PageFailure(status, reason); }
const capacity = (): never => { throw new DiagnosticCapacityError(); };

// Only called on the detached, bounded plain-data copy.
function fields(input: unknown, names: readonly string[]) {
  const data = record(input, names, 'participation packet fields');
  if (names.some(name => !Object.hasOwn(data, name))) return fail('invalid', 'invalid-input');
  return data;
}
function positive(input: unknown) {
  const value = revision(input, 'positive representation count');
  if (!value) return fail('invalid', 'invalid-input');
  return value;
}
const nullableId = (input: unknown) => input === null ? null : identifier(input, 'packet reference');
const nullablePosition = (input: unknown) => input === null ? null : parseAtoms(input).toString();

function limits(input: unknown) {
  const data = fields(copyDiagnosticJson(input, representationCaps),
    ['maxBytes', 'maxNodes', 'maxDepth', 'maxPages', 'maxRowsPerPage', 'maxRows']);
  const base = parseDiagnosticLimits({ maxBytes: data.maxBytes, maxNodes: data.maxNodes,
    maxDepth: data.maxDepth, maxRows: data.maxRows });
  const maxPages = positive(data.maxPages), maxRowsPerPage = positive(data.maxRowsPerPage);
  if (maxPages > 10000 || maxRowsPerPage > 10000) return capacity();
  return Object.freeze({ ...base, maxPages, maxRowsPerPage });
}
type Limits = ReturnType<typeof limits>;

function query(input: unknown, budget: Limits) {
  const data = fields(input, ['scope', 'viewer', 'round', 'asset', 'resource', 'sort', 'pageSize']);
  const scope = parseScenarioScope(data.scope);
  const rawViewer = fields(data.viewer, ['kind', 'scope', 'accountId']);
  const rawRound = fields(data.round, ['kind', 'scope', 'roundId', 'ruleVersion']);
  if (rawViewer.kind !== 'virtual-account' || rawRound.kind !== 'round' ||
      data.resource !== 'participation-history' || data.sort !== 'source-asc') return fail('invalid', 'invalid-input');
  const viewer = virtualAccount(parseScenarioScope(rawViewer.scope), rawViewer.accountId);
  const round = localRound(parseScenarioScope(rawRound.scope), rawRound.roundId, rawRound.ruleVersion);
  const asset = parseSimulatedAsset(data.asset);
  if ([viewer.scope, round.scope, asset.scope].some(value => scenarioKey(value) !== scenarioKey(scope))) {
    return fail('binding-mismatch', 'query-binding');
  }
  const pageSize = positive(data.pageSize);
  if (pageSize > budget.maxRowsPerPage) return capacity();
  return Object.freeze({ scope, viewer, round, asset, resource: 'participation-history' as const,
    sort: 'source-asc' as const, pageSize });
}
type Query = ReturnType<typeof query>;

function expectation(input: unknown, budget: Limits) {
  const data = fields(input, ['captureId', 'query', 'source', 'reference', 'capabilities', 'expectedFixedView', 'requests']);
  const rawSource = fields(data.source, ['sourceId', 'deploymentId', 'modelVersion', 'queryKey']);
  const source = Object.freeze({ sourceId: identifier(rawSource.sourceId, 'sourceId'),
    deploymentId: identifier(rawSource.deploymentId, 'deploymentId'), modelVersion: identifier(rawSource.modelVersion, 'modelVersion'),
    queryKey: identifier(rawSource.queryKey, 'queryKey') });
  const anchor = fields(data.expectedFixedView, ['domainId', 'referenceId', 'position', 'branchId']);
  const expectedFixedView = Object.freeze({ domainId: identifier(anchor.domainId, 'anchor domain'),
    referenceId: identifier(anchor.referenceId, 'anchor reference'), position: nullablePosition(anchor.position),
    branchId: nullableId(anchor.branchId) });
  if (!Array.isArray(data.requests) || !data.requests.length) return fail('invalid', 'invalid-input');
  if (data.requests.length > budget.maxPages) return capacity();
  const requests = Object.freeze(data.requests.map(raw => {
    const plan = fields(raw, ['requestId', 'offset', 'cursor']);
    return Object.freeze({ requestId: identifier(plan.requestId, 'page request'),
      offset: revision(plan.offset, 'planned offset'), cursor: nullableId(plan.cursor) });
  }));
  return Object.freeze({ captureId: identifier(data.captureId, 'captureId'), query: query(data.query, budget),
    source, expectedFixedView, requests, reference: data.reference, capabilities: data.capabilities });
}
type Expected = ReturnType<typeof expectation>;

function sourceExpectation(root: Expected, requestId: string) {
  return { binding: { scope: root.query.scope, ...root.source, requestId },
    reference: root.reference, capabilities: root.capabilities };
}
type BoundDiagnostic = Extract<SourceDiagnostic, { binding: unknown }>;
function checkedSource(expected: ReturnType<typeof sourceExpectation>, input: unknown, budget: Limits): BoundDiagnostic {
  const diagnostic = diagnoseSource(expected, input, { maxBytes: budget.maxBytes, maxNodes: budget.maxNodes,
    maxDepth: budget.maxDepth, maxRows: budget.maxRowsPerPage });
  if (diagnostic.status === 'capacity') return capacity();
  if (diagnostic.status === 'invalid') return fail('invalid', 'invalid-source');
  if (!('binding' in diagnostic)) return fail('binding-mismatch', 'source-binding');
  if (diagnostic.status !== 'empty' && diagnostic.status !== 'nonempty') return fail('source-error', diagnostic.status);
  return diagnostic;
}

function checkAnchor(root: Expected, diagnostic: BoundDiagnostic, known: { position: string | null; branchId: string | null }) {
  const fixed = diagnostic.fixedView, expected = root.expectedFixedView;
  if (!fixed) return fail('insufficient-evidence', 'missing-reference');
  if (fixed.state === 'invalidated') return fail('conflict', 'invalidated-reference');
  if (fixed.domainId !== expected.domainId || (fixed.referenceId !== null && fixed.referenceId !== expected.referenceId)) {
    return fail('conflict', 'reference-mismatch');
  }
  for (const key of ['position', 'branchId'] as const) {
    if (fixed[key] !== null && known[key] !== null && fixed[key] !== known[key]) return fail('conflict', 'anchor-conflict');
    if (expected[key] !== null && fixed[key] === null) return fail('insufficient-evidence', 'missing-anchor-evidence');
    if (fixed[key] !== null) known[key] = fixed[key];
  }
  if (fixed.state === 'unavailable') return fail('insufficient-evidence', 'reference-unavailable');
  if (fixed.referenceId === null) return fail('insufficient-evidence', 'missing-reference');
  const capabilities = [diagnostic.capabilities.fixedReference, diagnostic.capabilities.historical];
  if (capabilities.includes('unsupported')) return fail('insufficient-evidence', 'unsupported-capability');
  if (capabilities.includes('unknown')) return fail('insufficient-evidence', 'unknown-capability');
}

function row(input: unknown, expected: Query) {
  try {
    const data = fields(input, ['sourceRecordId', 'transactionId', 'accountId', 'roundId', 'ruleVersion', 'assetId',
      'ticketCount', 'amountAtoms', 'firstTicket', 'lastTicket', 'recordedAtMs']);
    const ticketCount = parseTicketCount(data.ticketCount), amountAtoms = parseTicketCount(data.amountAtoms);
    const firstTicket = parseTicketCount(data.firstTicket), lastTicket = parseTicketCount(data.lastTicket);
    if (lastTicket - firstTicket + BigInt(1) !== ticketCount ||
        amountAtoms !== ticketCount * (BigInt(10) ** BigInt(expected.asset.decimals))) return fail('invalid-row', 'row-values');
    if (data.accountId !== expected.viewer.accountId || data.roundId !== expected.round.roundId ||
        data.ruleVersion !== expected.round.ruleVersion || data.assetId !== expected.asset.assetId) return fail('invalid-row', 'row-binding');
    return Object.freeze({ sourceRecordId: identifier(data.sourceRecordId, 'source record'),
      transactionId: identifier(data.transactionId, 'simulated transaction'), accountId: expected.viewer.accountId,
      roundId: expected.round.roundId, ruleVersion: expected.round.ruleVersion, assetId: expected.asset.assetId,
      ticketCount: ticketCount.toString(), amountAtoms: amountAtoms.toString(), firstTicket: firstTicket.toString(),
      lastTicket: lastTicket.toString(), recordedAtMs: revision(data.recordedAtMs, 'record time') });
  } catch { return fail('invalid-row', 'invalid-row'); }
}
type Row = ReturnType<typeof row>;

function pageRange(input: unknown) {
  const data = fields(input, ['offset', 'total', 'cursor', 'nextCursor']);
  return Object.freeze({ offset: revision(data.offset, 'page offset'), total: revision(data.total, 'page total'),
    cursor: identifier(data.cursor, 'page cursor'), nextCursor: nullableId(data.nextCursor) });
}

function checkPacket(root: Expected, input: unknown, budget: Limits) {
  const packet = fields(input, ['schemaVersion', 'executionKind', 'captureId', 'pages']);
  if (packet.schemaVersion !== 1 || packet.executionKind !== executionKind) return fail('invalid', 'invalid-input');
  if (packet.captureId !== root.captureId) return fail('binding-mismatch', 'capture-binding');
  if (!Array.isArray(packet.pages) || !packet.pages.length) return fail('invalid-page-chain', 'missing-pages');
  const rawPages = packet.pages;
  if (rawPages.length > budget.maxPages) return capacity();
  if (rawPages.length !== root.requests.length) return fail('invalid-page-chain', 'request-plan');
  const knownAnchor = { position: root.expectedFixedView.position, branchId: root.expectedFixedView.branchId };
  const cursors = new Set<string>(), records = new Set<string>(), transactions = new Set<string>();
  let offset = 0, total: number | undefined, nextCursor: string | null = null, previousRow: Row | undefined;
  let firstSource: { expected: ReturnType<typeof sourceExpectation>; observation: unknown } | undefined;
  const diagnosticBudget = { maxBytes: budget.maxBytes, maxNodes: budget.maxNodes,
    maxDepth: budget.maxDepth, maxRows: budget.maxRowsPerPage };
  const pages = rawPages.map((rawPage, index) => {
    const data = fields(rawPage, ['query', 'observation', 'items', 'page']);
    const actualQuery = query(data.query, budget), request = root.requests[index];
    if (JSON.stringify(actualQuery) !== JSON.stringify(root.query)) return fail('binding-mismatch', 'query-binding');
    const page = pageRange(data.page);
    if (page.total > budget.maxRows) return capacity();
    if (!Array.isArray(data.items)) return fail('invalid-row', 'invalid-items');
    if (data.items.length > budget.maxRowsPerPage || offset + data.items.length > budget.maxRows) return capacity();
    if (index === 0) total = page.total;
    const last = index === rawPages.length - 1;
    if (request.offset !== offset || page.offset !== offset || page.total !== total || page.offset > page.total ||
        (page.total === 0 && rawPages.length !== 1) ||
        (page.total !== 0 && page.offset === page.total) || cursors.has(page.cursor) ||
        request.cursor !== nextCursor || (index > 0 && page.cursor !== request.cursor) ||
        data.items.length !== Math.min(root.query.pageSize, page.total - page.offset) ||
        last !== (page.nextCursor === null) || page.nextCursor === page.cursor) return fail('invalid-page-chain', 'page-chain');
    cursors.add(page.cursor);
    const trustedSource = sourceExpectation(root, request.requestId);
    const diagnostic = checkedSource(trustedSource, data.observation, budget);
    checkAnchor(root, diagnostic, knownAnchor);
    // Progress was independently diagnosed above. It is not fixed-view comparison evidence.
    const metadataExpectation = { ...trustedSource, reference: null };
    if (firstSource) {
      const comparison = compareSourceObservations(firstSource.expected, firstSource.observation,
        metadataExpectation, data.observation, diagnosticBudget);
      if (comparison.reason === 'input-capacity') return capacity();
      if (comparison.status !== 'compatible') return fail(comparison.status, comparison.reason);
    } else firstSource = { expected: metadataExpectation, observation: data.observation };
    const rawObservation = data.observation as { response: { rows: string[] } };
    const items = Object.freeze(data.items.map((value, rowIndex) => {
      const item = row(value, root.query);
      if (item.sourceRecordId !== rawObservation.response.rows[rowIndex]) return fail('invalid-row', 'row-evidence-link');
      if (records.has(item.sourceRecordId) || transactions.has(item.transactionId)) return fail('invalid-row', 'duplicate-row');
      if (previousRow && (BigInt(previousRow.lastTicket) >= BigInt(item.firstTicket) ||
          previousRow.recordedAtMs > item.recordedAtMs)) return fail('invalid-row', 'row-order');
      records.add(item.sourceRecordId); transactions.add(item.transactionId); previousRow = item;
      return item;
    }));
    if (diagnostic.rowCount !== items.length) return fail('invalid-row', 'row-evidence-link');
    offset += items.length; nextCursor = page.nextCursor;
    return Object.freeze({ query: actualQuery, diagnostic, items, page });
  });
  if (offset !== total) return fail('invalid-page-chain', 'incomplete-chain');
  return Object.freeze({ schemaVersion: 1 as const, executionKind, status: 'checked' as const,
    completion: 'supplied-chain-checked' as const, sourceCoverage: 'unverified' as const,
    captureId: root.captureId, query: root.query, source: root.source, expectedFixedView: root.expectedFixedView,
    rowCount: offset, pages: Object.freeze(pages) });
}

/** Data-only structural evidence. Never provider completeness, authorization or financial execution. */
export function validateParticipationPages(expectedInput: unknown, packetInput: unknown, inputLimits: unknown) {
  try {
    const budget = limits(inputLimits);
    const data = fields(copyDiagnosticJson({ expected: expectedInput, packet: packetInput }, {
      maxBytes: budget.maxBytes, maxNodes: budget.maxNodes, maxDepth: budget.maxDepth, maxRows: budget.maxRows,
    }), ['expected', 'packet']);
    return checkPacket(expectation(data.expected, budget), data.packet, budget);
  } catch (error) {
    const status: FailureStatus = error instanceof DiagnosticCapacityError ? 'capacity'
      : error instanceof PageFailure ? error.status : 'invalid';
    const reason = error instanceof DiagnosticCapacityError ? 'input-capacity'
      : error instanceof PageFailure ? error.reason : 'invalid-input';
    return Object.freeze({ schemaVersion: 1 as const, executionKind, status, reason });
  }
}

export type ParticipationPacketCheck = ReturnType<typeof validateParticipationPages>;
