import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { FoundationError, identifier, invalid, record } from '../../modules/foundation/validation';
import { mockTransaction } from '../../modules/foundation/references';
import { copyParticipationJson, sameClientValue } from '../../adapters/client/participation-client-values';
import { parseParticipationPage, parseParticipationRoundResult, parseParticipationTransactionResult,
  type ParticipationPage } from '../../adapters/client/participation-view-contract';
import { parseLocalLeaderboard } from '../../adapters/client/local-leaderboard-wire';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { MockQueryError } from '../../adapters/mock/query-errors';
import { failView, failureReply, LocalViewFailure } from '../local-view/service';
import type { PersistentParticipationReadRuntime } from '../local-pg/participation-read-runtime';
import { createAccessBinding, validateAccessPages, type AccessBinding, type AccessGrant, type AccessSlot,
  type AccessState, type AccessStore } from './state';

type Reader = Pick<PersistentParticipationReadRuntime, 'round' | 'transaction' | 'entries' | 'leaderboard'>;
type Reply = { status: number; body: unknown; cookie?: string };
type Request = ReturnType<typeof parseRequest>;
export const readAccessCookieName = 'play402_local_read_access_session';

function cookieToken(header: string | undefined) {
  const matches = (header ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(readAccessCookieName + '='));
  if (matches.length !== 1) return '';
  const token = matches[0].slice(readAccessCookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(token) ? token : '';
}

function tokenDigest(token: string, binding: AccessBinding) {
  return createHash('sha256').update('play402-local-read-access-token-v1\0')
    .update(binding.key).update('\0').update(token).digest('hex');
}

function parseRequest(input: unknown) {
  const data = record(copyParticipationJson(input),
    ['op', 'requestId', 'accessCode', 'accountId', 'transactionId', 'viewId', 'queryId', 'cursor'], 'read access request');
  const requestId = identifier(data.requestId, 'requestId');
  if (data.op === 'connect') {
    record(data, ['op', 'requestId', 'accessCode'], 'read access connect');
    return { op: 'connect' as const, requestId, accessCode: data.accessCode };
  }
  if (data.op === 'session' || data.op === 'disconnect') {
    record(data, ['op', 'requestId'], 'read access session command');
    return { op: data.op as 'session' | 'disconnect', requestId };
  }
  const accountId = identifier(data.accountId, 'accountId');
  if (data.op === 'round' || data.op === 'leaderboard') {
    record(data, ['op', 'requestId', 'accountId'], 'read access summary');
    return { op: data.op as 'round' | 'leaderboard', requestId, accountId };
  }
  if (data.op === 'transaction') {
    record(data, ['op', 'requestId', 'accountId', 'transactionId'], 'read access transaction');
    return { op: 'transaction' as const, requestId, accountId,
      transactionId: identifier(data.transactionId, 'transactionId') };
  }
  if (data.op === 'entries' || data.op === 'release') {
    record(data, data.op === 'entries' ? ['op', 'requestId', 'accountId', 'viewId', 'queryId', 'cursor']
      : ['op', 'requestId', 'accountId', 'viewId', 'queryId'], 'read access entries');
    const viewId = identifier(data.viewId, 'viewId'), queryId = identifier(data.queryId, 'queryId');
    if (data.op === 'release') return { op: 'release' as const, requestId, accountId, viewId, queryId };
    return { op: 'entries' as const, requestId, accountId, viewId, queryId,
      cursor: data.cursor === null ? null : identifier(data.cursor, 'cursor') };
  }
  return invalid('read access operation');
}

function success(requestId: string, data: unknown, cookie?: string): Reply {
  return { status: 200, body: { schemaVersion: 1, requestId, ok: true, data },
    ...(cookie === undefined ? {} : { cookie }) };
}

/** Isolated local operator reads. This class neither registers HTTP routes nor accepts a write runtime. */
export class PersistentLocalReadService {
  readonly #binding: AccessBinding;
  readonly #secret: Buffer;
  #closed = false;

  constructor(private readonly store: AccessStore, private readonly reader: Reader,
    metadata: unknown, accessCode: string, settings: unknown) {
    this.#binding = createAccessBinding(metadata, accessCode, settings);
    this.#secret = Buffer.from(accessCode, 'hex');
  }

  /** Release this instance only. Shared grants remain valid until explicit disconnect or rotation. */
  close() { this.#closed = true; this.#secret.fill(0); }

  #open() { if (this.#closed) failView('AUTH_REQUIRED', 401); }

  #grant(state: AccessState, digest: string): AccessGrant {
    this.#open();
    const grant = state.grants.find(item => item.tokenDigest === digest);
    if (!grant) return failView('AUTH_REQUIRED', 401);
    return grant;
  }

  #slot(grant: AccessGrant, request: Extract<Request, { op: 'entries' }>, generation?: string): AccessSlot {
    const slot = grant.slots.find(item => item.viewId === request.viewId);
    if (!slot || slot.accountId !== request.accountId || slot.queryId !== request.queryId ||
        (generation !== undefined && slot.generation !== generation)) return failView('CURSOR_UNAVAILABLE', 409);
    return slot;
  }

  async #capture(request: Extract<Request, { op: 'entries' }>): Promise<ParticipationPage[]> {
    const { metadata, limits } = this.#binding;
    const viewer = metadata.accounts.find(account => account.accountId === request.accountId)!;
    const query = this.reader.entries(metadata.scope, { maxSnapshots: 1, maxPageSize: metadata.pageSize });
    const pages: ParticipationPage[] = [];
    let cursor: string | null = null;
    do {
      this.#open();
      if (pages.length >= limits.maxPages) return failView('CAPACITY', 503);
      const page = parseParticipationPage(await query.read(metadata.scope, { requestId: request.requestId,
        scope: metadata.scope, viewer, sort: 'source-asc', pageSize: metadata.pageSize, cursor }),
      { round: metadata.round, asset: metadata.asset });
      if (!sameClientValue(page.query, { scope: metadata.scope, viewer, sort: 'source-asc', pageSize: metadata.pageSize }) ||
          page.requestId !== request.requestId || (cursor !== null && page.page.cursor !== cursor)) {
        return failView('QUERY_FAILED', 503);
      }
      if (Math.max(1, Math.ceil(page.page.total / metadata.pageSize)) > limits.maxPages) return failView('CAPACITY', 503);
      pages.push(page);
      if (Buffer.byteLength(JSON.stringify(pages), 'utf8') > limits.maxSnapshotBytes) return failView('CAPACITY', 503);
      cursor = page.page.nextCursor;
    } while (cursor !== null);
    return validateAccessPages(pages, request.accountId, this.#binding);
  }

  async #execute(request: Request, token: string): Promise<Reply> {
    this.#open();
    const digest = tokenDigest(token, this.#binding), { metadata, limits } = this.#binding;
    if (request.op === 'connect') {
      if (typeof request.accessCode !== 'string' || !/^[a-f0-9]{64}$/.test(request.accessCode) ||
          !timingSafeEqual(Buffer.from(request.accessCode, 'hex'), this.#secret)) return failView('AUTH_REQUIRED', 401);
      const nextToken = randomBytes(32).toString('hex'), nextDigest = tokenDigest(nextToken, this.#binding);
      await this.store.transact(this.#binding, state => {
        this.#open();
        const previous = state.grants.findIndex(grant => grant.tokenDigest === digest);
        if (previous === -1 && state.grants.length >= limits.maxSessions) return failView('CAPACITY', 503);
        if (state.grants.some(grant => grant.tokenDigest === nextDigest)) return failView('QUERY_FAILED', 503);
        if (previous !== -1) state.grants.splice(previous, 1);
        state.grants.push({ tokenDigest: nextDigest, slots: [] });
      });
      this.#open();
      return success(request.requestId, metadata, nextToken);
    }

    // A missing credential never causes a realm allocation or source read.
    if (!token) return failView('AUTH_REQUIRED', 401);
    if (request.op === 'session' || request.op === 'disconnect') {
      await this.store.transact(this.#binding, state => {
        const grant = this.#grant(state, digest);
        if (request.op === 'disconnect') state.grants.splice(state.grants.indexOf(grant), 1);
      });
      this.#open();
      return success(request.requestId, request.op === 'session' ? metadata : null,
        request.op === 'disconnect' ? '' : undefined);
    }

    const viewer = metadata.accounts.find(account => account.accountId === request.accountId);
    await this.store.transact(this.#binding, state => {
      this.#grant(state, digest);
      if (!viewer) return failView('ACCESS_DENIED', 403);
    });

    if (request.op === 'release') {
      await this.store.transact(this.#binding, state => {
        const grant = this.#grant(state, digest);
        const index = grant.slots.findIndex(slot => slot.viewId === request.viewId &&
          slot.queryId === request.queryId && slot.accountId === request.accountId);
        if (index !== -1) grant.slots.splice(index, 1);
      });
      this.#open();
      return success(request.requestId, null);
    }

    if (request.op === 'entries') {
      let generation: string | undefined;
      if (request.cursor === null) {
        generation = randomUUID();
        const reservedGeneration = generation;
        await this.store.transact(this.#binding, state => {
          const grant = this.#grant(state, digest), index = grant.slots.findIndex(slot => slot.viewId === request.viewId);
          if (index === -1 && grant.slots.length >= limits.maxViews) return failView('CAPACITY', 503);
          const slot: AccessSlot = { viewId: request.viewId, queryId: request.queryId,
            accountId: request.accountId, generation: reservedGeneration, pages: null };
          if (index === -1) grant.slots.push(slot); else grant.slots[index] = slot;
        });
        const pages = await this.#capture(request);
        await this.store.transact(this.#binding, state => {
          const slot = this.#slot(this.#grant(state, digest), request, reservedGeneration);
          slot.pages = pages;
        });
      }
      // Read and authorize the returned page in the same final transaction. No live source is used here.
      const page = await this.store.transact(this.#binding, state => {
        const slot = this.#slot(this.#grant(state, digest), request, generation);
        const saved = request.cursor === null ? slot.pages?.[0]
          : slot.pages?.find(item => item.page.cursor === request.cursor);
        if (!saved) return failView('CURSOR_UNAVAILABLE', 409);
        return parseParticipationPage({ ...saved, requestId: request.requestId },
          { round: metadata.round, asset: metadata.asset });
      });
      this.#open();
      return success(request.requestId, page);
    }

    let result: unknown;
    if (request.op === 'round') {
      const round = parseParticipationRoundResult(await this.reader.round(metadata.scope));
      if (!sameClientValue(round.scope, metadata.scope) || !sameClientValue(round.round.ref, metadata.round) ||
          !sameClientValue(round.round.asset, metadata.asset)) return failView('QUERY_FAILED', 503);
      result = round;
    } else if (request.op === 'leaderboard') {
      result = parseLocalLeaderboard(await this.reader.leaderboard(metadata.scope), metadata);
    } else {
      const ref = mockTransaction(metadata.scope, request.transactionId);
      const transaction = parseParticipationTransactionResult(await this.reader.transaction(metadata.scope,
        { viewer: viewer!, transaction: ref }));
      if (!sameClientValue(transaction.scope, metadata.scope) || !sameClientValue(transaction.viewer, viewer) ||
          !sameClientValue(transaction.transaction.ref, ref) || !sameClientValue(transaction.transaction.round, metadata.round) ||
          !sameClientValue(transaction.transaction.asset, metadata.asset)) return failView('QUERY_FAILED', 503);
      result = transaction;
    }
    await this.store.transact(this.#binding, state => { this.#grant(state, digest); });
    this.#open();
    return success(request.requestId, result);
  }

  async handle(input: unknown, cookie?: string): Promise<Reply> {
    let requestId: string | null = null, request: Request;
    try {
      const raw = record(copyParticipationJson(input),
        ['op', 'requestId', 'accessCode', 'accountId', 'transactionId', 'viewId', 'queryId', 'cursor'], 'read access request');
      requestId = identifier(raw.requestId, 'requestId');
      request = parseRequest(raw);
    } catch (error) {
      return failureReply(requestId, error instanceof FoundationError ? 'INVALID_REQUEST' : 'QUERY_FAILED',
        error instanceof FoundationError ? 400 : 503);
    }
    try { return await this.#execute(request, cookieToken(cookie)); }
    catch (error) {
      if (error instanceof LocalViewFailure) return failureReply(requestId, error.code, error.status);
      if (error instanceof MockStateError && error.code === 'NOT_FOUND') return failureReply(requestId, 'NOT_FOUND', 404);
      if (error instanceof MockQueryError) {
        if (error.code === 'CURSOR_UNAVAILABLE') return failureReply(requestId, 'CURSOR_UNAVAILABLE', 409);
        if (error.code === 'SOURCE_NOT_READY') return failureReply(requestId, 'NOT_READY', 409);
      }
      // Persisted-state and source schema failures are server failures, never malformed client requests.
      return failureReply(requestId, 'QUERY_FAILED', 503);
    }
  }
}
