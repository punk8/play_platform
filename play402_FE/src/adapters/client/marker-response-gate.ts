import { invalid } from '../../modules/foundation/validation';
import type { MarkerQueryPage } from '../mock/marker-query';
import { markerViewKey, parseMarkerFailure, parseMarkerPage, parseMarkerRequest, type MarkerViewRequest } from './marker-view-contract';

export type MarkerRequestTicket = Readonly<{ request: MarkerViewRequest }>;
type Expected = Readonly<{ snapshot: MarkerQueryPage['snapshot']; offset: number; total: number; cursor: string }>;
type Pending = Readonly<{ ticket: MarkerRequestTicket; key: string; expected: Expected | null }>;
const ignored = Object.freeze({ kind: 'ignored' as const });
const rejected = Object.freeze({ kind: 'rejected' as const });

function requestKey(request: MarkerViewRequest): string {
  const { requestId, cursor, ...view } = request;
  void requestId; void cursor;
  return markerViewKey(view);
}

/** One logical result slot, not a global cache, UI state manager, transport or authorization layer. */
export class MarkerResponseGate {
  #pending: Pending | null = null;
  #disposed = false;
  #epoch = {};

  /** A new attempt always invalidates old attempts, even when the same requestId is reused. */
  begin(input: unknown, previousPage?: unknown): MarkerRequestTicket {
    if (this.#disposed) return invalid('disposed response gate');
    const epoch = this.#epoch;
    const request = parseMarkerRequest(input);
    const key = requestKey(request);
    let expected: Expected | null = null;
    if (request.cursor === null) {
      if (previousPage !== undefined) return invalid('fresh request evidence');
    } else {
      const previous = parseMarkerPage(previousPage);
      if (key !== markerViewKey(previous.query)) return invalid('continuation view');
      let offset: number;
      if (request.cursor === previous.page.cursor) offset = previous.page.offset;
      else if (request.cursor === previous.page.nextCursor) offset = previous.page.offset + previous.items.length;
      else return invalid('continuation evidence');
      expected = Object.freeze({ snapshot: previous.snapshot, offset, total: previous.page.total, cursor: request.cursor });
    }
    // Do not revive a view invalidated/disposed during in-process input validation.
    if (this.#disposed || this.#epoch !== epoch) return invalid('interrupted request setup');
    const ticket: MarkerRequestTicket = Object.freeze({ request });
    this.#epoch = {};
    this.#pending = Object.freeze({ ticket, key, expected });
    return ticket;
  }

  receivePage(ticket: MarkerRequestTicket, input: unknown) {
    const pending = this.#pending;
    if (!pending || pending.ticket !== ticket) return ignored;
    let page: MarkerQueryPage;
    try { page = parseMarkerPage(input); } catch { return this.#pending === pending ? rejected : ignored; }
    // A non-JSON in-process object could re-enter during validation; it still cannot win a race.
    if (this.#pending !== pending) return ignored;
    if (page.requestId !== ticket.request.requestId || markerViewKey(page.query) !== pending.key) return rejected;
    if (pending.expected) {
      const expected = pending.expected;
      if (JSON.stringify(page.snapshot) !== JSON.stringify(expected.snapshot) || page.page.offset !== expected.offset || page.page.total !== expected.total || page.page.cursor !== expected.cursor) return rejected;
    } else if (page.page.offset !== 0) return rejected;
    this.invalidate();
    return Object.freeze({ kind: 'accepted' as const, page });
  }

  receiveError(ticket: MarkerRequestTicket, input: unknown) {
    const pending = this.#pending;
    if (!pending || pending.ticket !== ticket) return ignored;
    let error: ReturnType<typeof parseMarkerFailure>;
    try { error = parseMarkerFailure(input); } catch { return this.#pending === pending ? rejected : ignored; }
    if (this.#pending !== pending) return ignored;
    if (error.requestId !== ticket.request.requestId) return rejected;
    this.invalidate();
    return Object.freeze({ kind: 'accepted-error' as const, ...error });
  }

  /** Does not accept a raw exception, infer a timeout, or retry the transport. */
  receiveTransportFailure(ticket: MarkerRequestTicket) {
    if (!this.#pending || this.#pending.ticket !== ticket) return ignored;
    this.invalidate();
    return Object.freeze({ kind: 'accepted-transport-error' as const, requestId: ticket.request.requestId });
  }

  /** Call on a view/account disconnect even if no next request will be sent. */
  invalidate(): void { this.#pending = null; this.#epoch = {}; }

  cancel(ticket: MarkerRequestTicket): boolean {
    if (!this.#pending || this.#pending.ticket !== ticket) return false;
    this.invalidate();
    return true;
  }

  dispose(): void { this.invalidate(); this.#disposed = true; }
}
