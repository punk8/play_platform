import { randomBytes, timingSafeEqual } from 'node:crypto';
import { record, identifier, FoundationError } from '../../modules/foundation/validation';
import { mockTransaction } from '../../modules/foundation/references';
import { copyParticipationJson } from '../../adapters/client/participation-client-values';
import { parseLocalSession, type LocalSession, type LocalViewError } from '../../adapters/client/local-view-wire';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { MockQueryError } from '../../adapters/mock/query-errors';
import type { PersistentParticipationReadRuntime } from '../local-pg/participation-read-runtime';

type Reader = Pick<PersistentParticipationReadRuntime, 'round' | 'transaction' | 'entries' | 'leaderboard'>;
type Slot = { queryId: string; accountId: string; query: ReturnType<Reader['entries']> };
type Session = { slots: Map<string, Slot> };
export const sessionCookieName = 'play402_local_read_session';
export class LocalViewFailure extends Error {
  constructor(readonly code: LocalViewError, readonly status: number) { super(code); }
}
export const failView = (code: LocalViewError, status: number): never => { throw new LocalViewFailure(code, status); };
export function failureReply(requestId: string | null, code: LocalViewError, status: number) {
  return { status, body: { schemaVersion: 1, requestId, ok: false, error: { code } } };
}
function cookieToken(header: string | undefined) {
  const matches = (header ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(sessionCookieName + '='));
  if (matches.length !== 1) return '';
  const value = matches[0].slice(sessionCookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
}
/** Process-only local operator grants, not public player login. No write runtime is accepted. */
export class LocalReadService {
  readonly #metadata: LocalSession;
  readonly #secret: Buffer;
  readonly #sessions = new Map<string, Session>();
  #closed = false;
  constructor(private readonly reader: Reader, metadata: unknown, accessCode: string) {
    this.#metadata = parseLocalSession(metadata);
    if (!/^[a-f0-9]{64}$/.test(accessCode)) throw new Error('Invalid local connection code.');
    this.#secret = Buffer.from(accessCode, 'hex');
  }
  close() { this.#closed = true; this.#sessions.clear(); this.#secret.fill(0); }
  async handle(input: unknown, cookie?: string): Promise<{ status: number; body: unknown; cookie?: string }> {
    let requestId: string | null = null;
    try {
      const data = record(copyParticipationJson(input), ['op', 'requestId', 'accessCode', 'accountId', 'transactionId', 'viewId', 'queryId', 'cursor'], 'local request');
      requestId = identifier(data.requestId, 'requestId');
      if (this.#closed) return failView('AUTH_REQUIRED', 401);
      const token = cookieToken(cookie), session = this.#sessions.get(token);
      if (data.op === 'connect') {
        record(data, ['op', 'requestId', 'accessCode'], 'connect');
        if (typeof data.accessCode !== 'string' || !/^[a-f0-9]{64}$/.test(data.accessCode) ||
            !timingSafeEqual(Buffer.from(data.accessCode, 'hex'), this.#secret)) return failView('AUTH_REQUIRED', 401);
        if (!session && this.#sessions.size >= 8) return failView('CAPACITY', 503);
        if (session) this.#sessions.delete(token);
        const nextToken = randomBytes(32).toString('hex');
        this.#sessions.set(nextToken, { slots: new Map() });
        return { status: 200, body: { schemaVersion: 1, requestId, ok: true, data: this.#metadata }, cookie: nextToken };
      }
      if (!session) return failView('AUTH_REQUIRED', 401);
      if (data.op === 'session' || data.op === 'disconnect') {
        record(data, ['op', 'requestId'], 'session command');
        if (data.op === 'disconnect') this.#sessions.delete(token);
        return { status: 200, body: { schemaVersion: 1, requestId, ok: true, data: data.op === 'session' ? this.#metadata : null },
          ...(data.op === 'disconnect' ? { cookie: '' } : {}) };
      }
      const accountId = identifier(data.accountId, 'accountId'), viewer = this.#metadata.accounts.find(a => a.accountId === accountId);
      if (!viewer) return failView('ACCESS_DENIED', 403);
      const scope = this.#metadata.scope;
      let result: unknown, slot: Slot | undefined, viewId: string | undefined;
      if (data.op === 'round') {
        record(data, ['op', 'requestId', 'accountId'], 'round read');
        result = await this.reader.round(scope);
      } else if (data.op === 'leaderboard') {
        record(data, ['op', 'requestId', 'accountId'], 'local leaderboard read');
        result = await this.reader.leaderboard(scope);
      } else if (data.op === 'transaction') {
        record(data, ['op', 'requestId', 'accountId', 'transactionId'], 'transaction read');
        result = await this.reader.transaction(scope, { viewer, transaction: mockTransaction(scope, identifier(data.transactionId, 'transactionId')) });
      } else if (data.op === 'entries' || data.op === 'release') {
        record(data, data.op === 'entries' ? ['op', 'requestId', 'accountId', 'viewId', 'queryId', 'cursor'] : ['op', 'requestId', 'accountId', 'viewId', 'queryId'], 'ticket read');
        viewId = identifier(data.viewId, 'viewId');
        const queryId = identifier(data.queryId, 'queryId');
        slot = session.slots.get(viewId);
        if (data.op === 'release') {
          if (slot?.queryId === queryId && slot.accountId === accountId) session.slots.delete(viewId);
          result = null; slot = undefined; viewId = undefined;
        } else {
          const cursor = data.cursor === null ? null : identifier(data.cursor, 'cursor');
          if (cursor === null) {
            if (!slot && session.slots.size >= 8) return failView('CAPACITY', 503);
            // Explicit refresh replaces only this tab's query. Old in-flight completions cannot restore it.
            slot = { accountId, queryId, query: this.reader.entries(scope, { maxSnapshots: 1, maxPageSize: this.#metadata.pageSize }) };
            session.slots.set(viewId, slot);
          } else if (!slot || slot.accountId !== accountId || slot.queryId !== queryId) return failView('CURSOR_UNAVAILABLE', 409);
          result = await slot!.query.read(scope, { requestId, scope, viewer, sort: 'source-asc', pageSize: this.#metadata.pageSize, cursor });
        }
      } else return failView('INVALID_REQUEST', 400);
      if (this.#closed || this.#sessions.get(token) !== session) return failView('AUTH_REQUIRED', 401);
      if (viewId && session.slots.get(viewId) !== slot) return failView('CURSOR_UNAVAILABLE', 409);
      return { status: 200, body: { schemaVersion: 1, requestId, ok: true, data: result } };
    } catch (error) {
      if (error instanceof LocalViewFailure) return failureReply(requestId, error.code, error.status);
      if (error instanceof FoundationError) return failureReply(requestId, 'INVALID_REQUEST', 400);
      if (error instanceof MockStateError && error.code === 'NOT_FOUND') return failureReply(requestId, 'NOT_FOUND', 404);
      if (error instanceof MockQueryError) {
        if (error.code === 'CURSOR_UNAVAILABLE') return failureReply(requestId, 'CURSOR_UNAVAILABLE', 409);
        if (error.code === 'SOURCE_NOT_READY') return failureReply(requestId, 'NOT_READY', 409);
      }
      return failureReply(requestId, 'QUERY_FAILED', 503);
    }
  }
}
