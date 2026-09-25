import { invalid } from '../../modules/foundation/validation';
import { sameClientValue } from './participation-client-values';
import { matchParticipationResult, orderedParticipationRows, parseParticipationFailure, parseParticipationPage, parseParticipationRequest,
  parseParticipationRoundResult, parseParticipationTransactionResult, participationRequestKey,
  type ParticipationPage, type ParticipationViewRequest } from './participation-view-contract';

export type ParticipationRequestTicket = Readonly<{ request: ParticipationViewRequest }>;
type Expected = Readonly<{ previous: ParticipationPage; offset: number; cursor: string; samePage: boolean }>;
type Pending = Readonly<{ ticket: ParticipationRequestTicket; expected: Expected | null }>;
const ignored = Object.freeze({ kind: 'ignored' as const }), rejected = Object.freeze({ kind: 'rejected' as const });

/** One result slot, not a UI state manager, network client or purchase controller. */
export class ParticipationResponseGate {
  #pending: Pending | null = null;
  #disposed = false;
  #epoch = {};

  begin(input: unknown, previousPage?: unknown): ParticipationRequestTicket {
    if (this.#disposed) return invalid('disposed participation gate');
    const epoch = this.#epoch, request = parseParticipationRequest(input);
    let expected: Expected | null = null;
    if (request.kind === 'entries' && request.cursor !== null) {
      const previous = parseParticipationPage(previousPage, { round: request.round, asset: request.asset });
      const previousRequest = { ...previous.query, kind: 'entries', requestId: previous.requestId, cursor: null, round: request.round, asset: request.asset };
      if (participationRequestKey(previousRequest) !== participationRequestKey(request)) return invalid('previous page query');
      const samePage = request.cursor === previous.page.cursor;
      if (!samePage && request.cursor !== previous.page.nextCursor) return invalid('previous page cursor');
      expected = Object.freeze({ previous, samePage, cursor: request.cursor,
        offset: samePage ? previous.page.offset : previous.page.offset + previous.items.length });
    } else if (previousPage !== undefined) return invalid('unexpected previous page');
    if (this.#disposed || this.#epoch !== epoch) return invalid('interrupted participation request');
    const ticket = Object.freeze({ request });
    this.#epoch = {}; this.#pending = Object.freeze({ ticket, expected });
    return ticket;
  }

  receive(ticket: ParticipationRequestTicket, input: unknown) {
    const pending = this.#pending;
    if (!pending || pending.ticket !== ticket) return ignored;
    const request = ticket.request;
    try {
      let result;
      if (request.kind === 'round') {
        const value = parseParticipationRoundResult(input); matchParticipationResult(request, value);
        result = Object.freeze({ kind: 'accepted' as const, resource: 'round' as const, value });
      } else if (request.kind === 'transaction') {
        const value = parseParticipationTransactionResult(input); matchParticipationResult(request, value);
        result = Object.freeze({ kind: 'accepted' as const, resource: 'transaction' as const, value });
      } else {
        const value = parseParticipationPage(input, { round: request.round, asset: request.asset }); matchParticipationResult(request, value);
        const expected = pending.expected;
        if (expected) {
          const previous = expected.previous;
          if (!sameClientValue(value.snapshot, previous.snapshot) || value.page.cursor !== expected.cursor ||
              value.page.offset !== expected.offset || value.page.total !== previous.page.total) return this.#pending === pending ? rejected : ignored;
          if (expected.samePage) {
            if (!sameClientValue(value.items, previous.items) || value.page.nextCursor !== previous.page.nextCursor) return this.#pending === pending ? rejected : ignored;
          } else {
            const previousEvents = new Set(previous.items.map(row => row.eventId)), previousTransactions = new Set(previous.items.map(row => row.transactionId));
            if (value.items.some(row => previousEvents.has(row.eventId) || previousTransactions.has(row.transactionId))) return this.#pending === pending ? rejected : ignored;
            orderedParticipationRows([...previous.items, ...value.items], request.sort);
          }
        } else if (value.page.offset !== 0) return this.#pending === pending ? rejected : ignored;
        result = Object.freeze({ kind: 'accepted' as const, resource: 'entries' as const, value });
      }
      if (this.#pending !== pending) return ignored;
      this.invalidate(); return result;
    } catch { return this.#pending === pending ? rejected : ignored; }
  }

  receiveError(ticket: ParticipationRequestTicket, input: unknown) {
    const pending = this.#pending;
    if (!pending || pending.ticket !== ticket) return ignored;
    try {
      const failure = parseParticipationFailure(input);
      if (this.#pending !== pending) return ignored;
      if (failure.requestId !== ticket.request.requestId) return rejected;
      this.invalidate(); return Object.freeze({ kind: 'accepted-error' as const, ...failure });
    } catch { return this.#pending === pending ? rejected : ignored; }
  }
  receiveTransportFailure(ticket: ParticipationRequestTicket) {
    if (!this.#pending || this.#pending.ticket !== ticket) return ignored;
    this.invalidate(); return Object.freeze({ kind: 'accepted-transport-error' as const, requestId: ticket.request.requestId });
  }
  invalidate(): void { this.#pending = null; this.#epoch = {}; }
  cancel(ticket: ParticipationRequestTicket): boolean {
    if (!this.#pending || this.#pending.ticket !== ticket) return false;
    this.invalidate(); return true;
  }
  dispose(): void { this.invalidate(); this.#disposed = true; }
}
