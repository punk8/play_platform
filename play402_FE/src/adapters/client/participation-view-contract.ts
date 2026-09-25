import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { parseSimulatedAsset } from '../../modules/foundation/references';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { clientAccount, clientAmount, clientBinding, clientRound, clientScopeMatch, clientTransaction, clientUnit, copyParticipationJson, sameClientValue } from './participation-client-values';
import type { PersistentParticipationReadRuntime } from '../../server/local-pg/participation-read-runtime';
import type { MemoryParticipationQuery } from '../mock/participation-query';
import type { ParticipationTransaction } from '../mock/participation-ledger';
import type { QueryErrorCode } from '../mock/query-errors';

export type ParticipationRoundResult = Awaited<ReturnType<PersistentParticipationReadRuntime['round']>>;
export type ParticipationTransactionResult = Awaited<ReturnType<PersistentParticipationReadRuntime['transaction']>>;
export type ParticipationPage = Awaited<ReturnType<MemoryParticipationQuery['read']>>;
export type ParticipationBinding = ReturnType<typeof clientBinding>;

export function parseParticipationRequest(input: unknown) {
  const safe = copyParticipationJson(input);
  const data = record(safe, ['kind', 'requestId', 'scope', 'viewer', 'round', 'asset', 'transaction', 'sort', 'pageSize', 'cursor'], 'participation client request');
  const scope = parseScenarioScope(data.scope), viewer = clientAccount(data.viewer);
  clientScopeMatch(scope, viewer.scope);
  const base = { requestId: identifier(data.requestId, 'requestId'), scope, viewer };
  if (data.kind === 'round') {
    record(safe, ['kind', 'requestId', 'scope', 'viewer'], 'round request');
    return Object.freeze({ kind: 'round' as const, ...base });
  }
  const binding = clientBinding({ round: data.round, asset: data.asset }); clientScopeMatch(scope, binding.round.scope);
  if (data.kind === 'transaction') {
    record(safe, ['kind', 'requestId', 'scope', 'viewer', 'round', 'asset', 'transaction'], 'transaction request');
    const transaction = clientTransaction(data.transaction); clientScopeMatch(scope, transaction.scope);
    return Object.freeze({ kind: 'transaction' as const, ...base, ...binding, transaction });
  }
  if (data.kind !== 'entries') return invalid('client query kind');
  record(safe, ['kind', 'requestId', 'scope', 'viewer', 'round', 'asset', 'sort', 'pageSize', 'cursor'], 'entries request');
  const pageSize = revision(data.pageSize, 'pageSize');
  if (!pageSize || (data.sort !== 'source-asc' && data.sort !== 'source-desc')) return invalid('client page or order');
  return Object.freeze({ kind: 'entries' as const, ...base, ...binding, sort: data.sort, pageSize,
    cursor: data.cursor === null ? null : identifier(data.cursor, 'cursor') });
}
export type ParticipationViewRequest = ReturnType<typeof parseParticipationRequest>;
export function participationRequestKey(input: unknown) {
  const req = parseParticipationRequest(input), common = [req.kind, scenarioKey(req.scope), req.viewer.accountId];
  if (req.kind === 'round') return JSON.stringify(common);
  const binding = [req.round.roundId, req.round.ruleVersion, req.asset.assetId, req.asset.symbol, req.asset.decimals];
  return JSON.stringify([...common, ...binding, ...(req.kind === 'transaction' ? [req.transaction.id] : [req.sort, req.pageSize])]);
}
function checkpoint(input: unknown, projectionRevision: number) {
  const data = record(input, ['journalRevision', 'clockRevision', 'observedAtMs', 'sourceDigest'], 'client checkpoint');
  const journalRevision = revision(data.journalRevision, 'journal revision'), clockRevision = revision(data.clockRevision, 'clock revision');
  if (BigInt(projectionRevision) > BigInt(journalRevision) + BigInt(clockRevision) ||
      typeof data.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(data.sourceDigest)) return invalid('client checkpoint evidence');
  return Object.freeze({ journalRevision, clockRevision, observedAtMs: revision(data.observedAtMs, 'checkpoint time'), sourceDigest: data.sourceDigest });
}
function freshness(input: unknown, saved: ReturnType<typeof checkpoint>) {
  const data = record(input, ['state', 'sourceJournalRevision', 'sourceClockRevision'], 'client freshness');
  const sourceJournalRevision = revision(data.sourceJournalRevision, 'source journal revision'), sourceClockRevision = revision(data.sourceClockRevision, 'source clock revision');
  if (sourceJournalRevision < saved.journalRevision || sourceClockRevision < saved.clockRevision) return invalid('future projection');
  const state = sourceJournalRevision === saved.journalRevision && sourceClockRevision === saved.clockRevision ? 'current' : 'behind';
  if (data.state !== state) return invalid('client freshness state');
  return Object.freeze({ state, sourceJournalRevision, sourceClockRevision });
}
export function parseParticipationRoundResult(input: unknown): ParticipationRoundResult {
  const data = record(copyParticipationJson(input), ['scope', 'projectionRevision', 'checkpoint', 'freshness', 'round'], 'client round result');
  const scope = parseScenarioScope(data.scope), projectionRevision = revision(data.projectionRevision, 'projection revision');
  const saved = checkpoint(data.checkpoint, projectionRevision), fresh = freshness(data.freshness, saved);
  const raw = record(data.round, ['ref', 'asset', 'opensAtMs', 'closesAtMs', 'limits', 'unitPriceAtoms', 'totalTickets', 'participationAmountAtoms', 'participantCount', 'successfulPurchases', 'status'], 'client round data');
  const ref = clientRound(raw.ref), asset = parseSimulatedAsset(raw.asset); clientScopeMatch(scope, ref.scope); clientScopeMatch(scope, asset.scope);
  const opensAtMs = revision(raw.opensAtMs, 'round open'), closesAtMs = revision(raw.closesAtMs, 'round close');
  if (closesAtMs <= opensAtMs) return invalid('round window');
  const limitsRaw = record(raw.limits, ['perPurchaseTickets', 'perAccountTickets', 'roundTickets'], 'client round limits');
  const limits = Object.freeze({ perPurchaseTickets: clientAmount(limitsRaw.perPurchaseTickets, true),
    perAccountTickets: clientAmount(limitsRaw.perAccountTickets, true), roundTickets: clientAmount(limitsRaw.roundTickets, true) });
  const unitPriceAtoms = clientAmount(raw.unitPriceAtoms, true), totalTickets = clientAmount(raw.totalTickets), participationAmountAtoms = clientAmount(raw.participationAmountAtoms);
  const participantCount = revision(raw.participantCount, 'participant count'), successfulPurchases = revision(raw.successfulPurchases, 'purchase count');
  const status = saved.observedAtMs < opensAtMs ? 'not-open' : saved.observedAtMs >= closesAtMs ? 'closed' : 'open';
  if (raw.status !== status || BigInt(unitPriceAtoms) !== clientUnit(asset.decimals) ||
      BigInt(participationAmountAtoms) !== BigInt(totalTickets) * BigInt(unitPriceAtoms) ||
      BigInt(totalTickets) > BigInt(limits.roundTickets) || participantCount > successfulPurchases ||
      BigInt(successfulPurchases) > BigInt(totalTickets) || BigInt(successfulPurchases) * BigInt(3) > BigInt(saved.journalRevision) ||
      (totalTickets === '0') !== (successfulPurchases === 0) || (successfulPurchases === 0) !== (participantCount === 0) ||
      (status === 'not-open' && totalTickets !== '0')) return invalid('round totals');
  return Object.freeze({ scope, projectionRevision, checkpoint: saved, freshness: fresh,
    round: Object.freeze({ ref, asset, opensAtMs, closesAtMs, limits, unitPriceAtoms, totalTickets, participationAmountAtoms, participantCount, successfulPurchases, status }) });
}
function entry(input: unknown) {
  const data = record(input, ['transactionId', 'accountId', 'roundId', 'ruleVersion', 'assetId', 'ticketCount', 'amountAtoms', 'firstTicket', 'lastTicket', 'recordedAtMs'], 'client ticket entry');
  const ticketCount = clientAmount(data.ticketCount, true), amountAtoms = clientAmount(data.amountAtoms, true);
  const firstTicket = clientAmount(data.firstTicket, true), lastTicket = clientAmount(data.lastTicket, true);
  if (BigInt(lastTicket) - BigInt(firstTicket) + BigInt(1) !== BigInt(ticketCount)) return invalid('inclusive ticket range');
  return Object.freeze({ transactionId: identifier(data.transactionId, 'entry transaction'), accountId: identifier(data.accountId, 'entry account'),
    roundId: identifier(data.roundId, 'entry round'), ruleVersion: identifier(data.ruleVersion, 'entry rule'), assetId: identifier(data.assetId, 'entry asset'),
    ticketCount, amountAtoms, firstTicket, lastTicket, recordedAtMs: revision(data.recordedAtMs, 'entry time') });
}
function matchEntry(row: ReturnType<typeof entry>, binding: ParticipationBinding, accountId: string) {
  if (row.accountId !== accountId || row.roundId !== binding.round.roundId || row.ruleVersion !== binding.round.ruleVersion ||
      row.assetId !== binding.asset.assetId || BigInt(row.amountAtoms) !== BigInt(row.ticketCount) * clientUnit(binding.asset.decimals)) return invalid('ticket entry binding');
}
export function orderedParticipationRows(rows: ParticipationPage['items'], sort: 'source-asc' | 'source-desc') {
  for (let i = 1; i < rows.length; i++) {
    const earlier = sort === 'source-asc' ? rows[i - 1] : rows[i], later = sort === 'source-asc' ? rows[i] : rows[i - 1];
    if (BigInt(earlier.lastTicket) >= BigInt(later.firstTicket) || earlier.recordedAtMs > later.recordedAtMs) return invalid('ticket order');
  }
}
export function parseParticipationPage(input: unknown, inputBinding: unknown): ParticipationPage {
  const binding = clientBinding(inputBinding);
  const data = record(copyParticipationJson(input), ['schemaVersion', 'requestId', 'query', 'snapshot', 'items', 'page'], 'client participation page');
  if (data.schemaVersion !== 1) return invalid('page schema');
  const rawQuery = record(data.query, ['scope', 'viewer', 'sort', 'pageSize'], 'page query');
  const scope = parseScenarioScope(rawQuery.scope), viewer = clientAccount(rawQuery.viewer);
  clientScopeMatch(scope, viewer.scope); clientScopeMatch(scope, binding.round.scope);
  const pageSize = revision(rawQuery.pageSize, 'page size');
  if (!pageSize || (rawQuery.sort !== 'source-asc' && rawQuery.sort !== 'source-desc')) return invalid('page order or size');
  const query = Object.freeze({ scope, viewer, sort: rawQuery.sort, pageSize });
  const snap = record(data.snapshot, ['snapshotId', 'scope', 'projectionVersion', 'projectionRevision', 'checkpoint', 'syncAtCapture', 'consistency', 'freshness', 'executionKind'], 'page snapshot');
  const snapScope = parseScenarioScope(snap.scope); clientScopeMatch(scope, snapScope);
  if (snap.projectionVersion !== 'participation-read-v1' || snap.consistency !== 'fixed-snapshot' || snap.freshness !== 'not-rechecked' || snap.executionKind !== 'simulated-participation') return invalid('page source kind');
  const projectionRevision = revision(snap.projectionRevision, 'page projection revision'), saved = checkpoint(snap.checkpoint, projectionRevision);
  const snapshot = Object.freeze({ snapshotId: identifier(snap.snapshotId, 'snapshotId'), scope: snapScope,
    projectionVersion: 'participation-read-v1' as const, projectionRevision, checkpoint: saved, syncAtCapture: freshness(snap.syncAtCapture, saved),
    consistency: 'fixed-snapshot' as const, freshness: 'not-rechecked' as const, executionKind: 'simulated-participation' as const });
  if (!Array.isArray(data.items)) return invalid('page items');
  const items = data.items.map(raw => {
    const event = record(raw, ['eventId', 'eventType', 'transactionId', 'accountId', 'roundId', 'ruleVersion', 'assetId', 'ticketCount', 'amountAtoms', 'firstTicket', 'lastTicket', 'recordedAtMs'], 'page event');
    if (event.eventType !== 'local.participation-recorded') return invalid('page event type');
    const { eventId, eventType, ...fields } = event; void eventType;
    const row = entry(fields); matchEntry(row, binding, viewer.accountId);
    if (row.recordedAtMs > saved.observedAtMs) return invalid('future ticket');
    const id = identifier(eventId, 'eventId');
    if (!/^local-entry-event-[a-f0-9]{64}$/.test(id)) return invalid('local entry event identifier');
    return Object.freeze({ eventId: id as `local-entry-event-${string}`, eventType: 'local.participation-recorded' as const, ...row });
  });
  if (new Set(items.map(row => row.eventId)).size !== items.length || new Set(items.map(row => row.transactionId)).size !== items.length) return invalid('duplicate ticket');
  orderedParticipationRows(items, query.sort);
  const p = record(data.page, ['offset', 'total', 'cursor', 'nextCursor'], 'page range');
  const offset = revision(p.offset, 'page offset'), total = revision(p.total, 'page total'), cursor = identifier(p.cursor, 'page cursor');
  const nextCursor = p.nextCursor === null ? null : identifier(p.nextCursor, 'next cursor');
  if (offset > total || (offset === total && total !== 0) || offset % pageSize !== 0 ||
      items.length !== Math.min(pageSize, total - offset) || (offset + items.length < total) !== (nextCursor !== null) ||
      nextCursor === cursor || BigInt(total) * BigInt(3) > BigInt(saved.journalRevision)) return invalid('page dimensions');
  return Object.freeze({ schemaVersion: 1, requestId: identifier(data.requestId, 'page requestId'), query, snapshot,
    items: Object.freeze(items), page: Object.freeze({ offset, total, cursor, nextCursor }) });
}
const failureReasons = ['ROUND_NOT_OPEN', 'ROUND_CLOSED', 'PURCHASE_LIMIT', 'ACCOUNT_LIMIT', 'ROUND_LIMIT', 'INSUFFICIENT_BALANCE'] as const;
function transaction(input: unknown, scope: ScenarioScope): ParticipationTransaction {
  const data = record(input, ['ref', 'requestId', 'actor', 'asset', 'round', 'ticketCount', 'amountAtoms', 'createdAtMs', 'updatedAtMs', 'status', 'approval', 'receipt'], 'client transaction data');
  const ref = clientTransaction(data.ref), actor = clientAccount(data.actor), round = clientRound(data.round), asset = parseSimulatedAsset(data.asset);
  for (const bound of [ref.scope, actor.scope, round.scope, asset.scope]) clientScopeMatch(scope, bound);
  const ticketCount = clientAmount(data.ticketCount, true), amountAtoms = clientAmount(data.amountAtoms, true);
  const createdAtMs = revision(data.createdAtMs, 'created time'), updatedAtMs = revision(data.updatedAtMs, 'updated time');
  const status = data.status;
  if (!['awaiting-confirmation', 'approved', 'rejected', 'confirmed', 'failed'].includes(status as string) ||
      BigInt(amountAtoms) !== BigInt(ticketCount) * clientUnit(asset.decimals) || updatedAtMs < createdAtMs) return invalid('transaction amount or state');
  const base = { ref, requestId: identifier(data.requestId, 'purchase requestId'), actor, asset, round, ticketCount, amountAtoms, createdAtMs, updatedAtMs };
  if (status === 'awaiting-confirmation' || status === 'rejected') {
    if (Object.hasOwn(data, 'approval') || Object.hasOwn(data, 'receipt') || (status === 'awaiting-confirmation' && createdAtMs !== updatedAtMs)) return invalid('unapproved transaction evidence');
    return Object.freeze({ ...base, status });
  }
  const rawApproval = record(data.approval, ['commandId', 'accountId', 'amountAtoms', 'approvedAtMs'], 'client approval');
  const approval = Object.freeze({ commandId: identifier(rawApproval.commandId, 'approval command'), accountId: identifier(rawApproval.accountId, 'approval account'),
    amountAtoms: clientAmount(rawApproval.amountAtoms, true), approvedAtMs: revision(rawApproval.approvedAtMs, 'approval time') });
  if (approval.accountId !== actor.accountId || approval.amountAtoms !== amountAtoms || approval.approvedAtMs < createdAtMs || approval.approvedAtMs > updatedAtMs) return invalid('approval binding');
  if (status === 'approved') {
    if (Object.hasOwn(data, 'receipt') || approval.approvedAtMs !== updatedAtMs) return invalid('approved transaction evidence');
    return Object.freeze({ ...base, status, approval });
  }
  const raw = record(data.receipt, ['receiptId', 'executionKind', 'outcome', 'transactionId', 'recordedAtMs', 'reason', 'accountId', 'roundId', 'ruleVersion', 'assetId', 'ticketCount', 'amountAtoms', 'firstTicket', 'lastTicket'], 'client receipt');
  if (raw.executionKind !== 'simulated-participation' || raw.outcome !== status || raw.transactionId !== ref.id || raw.recordedAtMs !== updatedAtMs) return invalid('receipt binding');
  const receiptId = identifier(raw.receiptId, 'receiptId');
  if (status === 'failed') {
    record(raw, ['receiptId', 'executionKind', 'outcome', 'transactionId', 'recordedAtMs', 'reason'], 'failed receipt');
    const reason = raw.reason as typeof failureReasons[number];
    if (!failureReasons.includes(reason)) return invalid('receipt failure reason');
    return Object.freeze({ ...base, status, approval, receipt: Object.freeze({ receiptId, executionKind: 'simulated-participation', outcome: 'failed', transactionId: ref.id, recordedAtMs: updatedAtMs, reason }) });
  }
  if (status !== 'confirmed') return invalid('transaction status');
  const { receiptId: omitId, executionKind, outcome, ...entryFields } = raw; void omitId; void executionKind; void outcome;
  const row = entry(entryFields); matchEntry(row, { round, asset }, actor.accountId);
  if (row.ticketCount !== ticketCount || row.amountAtoms !== amountAtoms) return invalid('confirmed receipt amount');
  return Object.freeze({ ...base, status, approval, receipt: Object.freeze({ receiptId, executionKind: 'simulated-participation', outcome: 'confirmed', ...row }) });
}
export function parseParticipationTransactionResult(input: unknown): ParticipationTransactionResult {
  const data = record(copyParticipationJson(input), ['scope', 'viewer', 'sourceJournalRevision', 'observedAtMs', 'transaction', 'recordSync'], 'client transaction result');
  const scope = parseScenarioScope(data.scope), viewer = clientAccount(data.viewer); clientScopeMatch(scope, viewer.scope);
  const tx = transaction(data.transaction, scope), sourceJournalRevision = revision(data.sourceJournalRevision, 'transaction source revision'), observedAtMs = revision(data.observedAtMs, 'transaction observed time');
  const minimum = tx.status === 'awaiting-confirmation' ? 1 : tx.status === 'approved' || tx.status === 'rejected' ? 2 : 3;
  if (viewer.accountId !== tx.actor.accountId || observedAtMs < tx.updatedAtMs || sourceJournalRevision < minimum) return invalid('transaction view binding');
  const raw = record(data.recordSync, ['state', 'projectionRevision'], 'ticket synchronization');
  const projectionRevision = raw.projectionRevision === null ? null : revision(raw.projectionRevision, 'ticket projection revision');
  const state = raw.state;
  if (tx.status === 'confirmed' ? !(state === 'synced' || state === 'not-synced') || (state === 'synced' && projectionRevision === null) : state !== 'not-applicable') return invalid('ticket synchronization state');
  return Object.freeze({ scope, viewer, sourceJournalRevision, observedAtMs, transaction: tx,
    recordSync: Object.freeze({ state: state as 'synced' | 'not-synced' | 'not-applicable', projectionRevision }) });
}
const queryCodes: readonly QueryErrorCode[] = ['INVALID_INPUT', 'CONTEXT_MISMATCH', 'QUERY_MISMATCH', 'CURSOR_UNAVAILABLE', 'SOURCE_NOT_READY', 'SOURCE_UNAVAILABLE', 'SOURCE_INVALID', 'QUERY_CAPACITY_EXCEEDED', 'INTERNAL_ERROR'];
export function parseParticipationFailure(input: unknown) {
  const data = record(copyParticipationJson(input), ['schemaVersion', 'requestId', 'error'], 'client query failure');
  if (data.schemaVersion !== 1) return invalid('query failure version');
  const error = record(data.error, ['code', 'message'], 'client query error');
  if (typeof error.code !== 'string' || !queryCodes.includes(error.code as QueryErrorCode) || typeof error.message !== 'string' || error.message.length > 1024) return invalid('query failure code');
  return Object.freeze({ requestId: identifier(data.requestId, 'query failure request'), code: error.code as QueryErrorCode });
}

/** Match current selected identities, not authenticity or authorization. */
export function matchParticipationResult(request: ParticipationViewRequest, result: ParticipationRoundResult | ParticipationPage | ParticipationTransactionResult) {
  if (request.kind === 'entries') {
    const page = result as ParticipationPage;
    if (page.requestId !== request.requestId || !sameClientValue(page.query, { scope: request.scope, viewer: request.viewer, sort: request.sort, pageSize: request.pageSize })) return invalid('page request binding');
  } else {
    const view = result as ParticipationRoundResult | ParticipationTransactionResult;
    clientScopeMatch(request.scope, view.scope);
    if (request.kind === 'transaction') {
      const tx = view as ParticipationTransactionResult;
      if (!sameClientValue(tx.viewer, request.viewer) || !sameClientValue(tx.transaction.ref, request.transaction) ||
          !sameClientValue(tx.transaction.round, request.round) || !sameClientValue(tx.transaction.asset, request.asset)) return invalid('transaction request binding');
    }
  }
}
