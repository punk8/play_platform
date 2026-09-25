import { ParticipationResponseGate } from './participation-response-gate';
import { parseLocalReply, parseLocalSession, type LocalSession, type LocalViewError } from './local-view-wire';
import { sameClientValue } from './participation-client-values';
import { parseLocalLeaderboard, type LocalLeaderboard } from './local-leaderboard-wire';
import type { ParticipationPage, ParticipationRoundResult, ParticipationTransactionResult, ParticipationViewRequest } from './participation-view-contract';

type Resource = 'round' | 'entries' | 'transaction';
type Result<T> = Readonly<{ phase: 'idle' | 'loading' | 'ready' | 'error'; value: T | null; message: string | null }>;
export type LocalViewState = Readonly<{
  status: 'checking' | 'disconnected' | 'connecting' | 'connected' | 'disconnecting';
  session: LocalSession | null; accountId: string; notice: string | null;
  round: Result<ParticipationRoundResult>; entries: Result<ParticipationPage>; transaction: Result<ParticipationTransactionResult>;
  leaderboard: Result<LocalLeaderboard>;
}>;
export type LocalTransport = (body: Readonly<Record<string, unknown>>) => Promise<unknown>;
const idle = () => Object.freeze({ phase: 'idle' as const, value: null, message: null });
const loading = () => Object.freeze({ phase: 'loading' as const, value: null, message: null });
const failure = (message: string) => Object.freeze({ phase: 'error' as const, value: null, message });
const initial = (): LocalViewState => Object.freeze({ status: 'checking', session: null, accountId: '', notice: null, round: idle(), entries: idle(), transaction: idle(), leaderboard: idle() });
const messages: Record<LocalViewError, string> = {
  AUTH_REQUIRED: 'This connection is invalid or has ended. Enter the local access code again.',
  ACCESS_DENIED: 'This connection cannot access that account.',
  INVALID_REQUEST: 'Invalid query parameters. Check them and try again.',
  NOT_FOUND: 'This transaction was not found under the current account.',
  NOT_READY: 'Data is not synced. Sync it using the local development tools, then refresh.',
  CURSOR_UNAVAILABLE: 'This page snapshot has expired. Refresh your tickets manually.',
  CAPACITY: 'Local queries have reached capacity. End unused connections and try again.',
  QUERY_FAILED: 'Data is temporarily unavailable. Refresh manually later. A failed query does not mean a failed purchase.',
};
const unknownFailure = 'No valid query result was received. Retry manually. No purchase will be retried automatically.';
/** Owns displayed data, never balances. A fresh controller is one browser tab's query slot. */
export class LocalViewController {
  #state = initial();
  #listeners = new Set<() => void>();
  #epoch = {};
  #boardAttempt = {};
  #active = false;
  #viewId = '';
  #queryId = '';
  readonly #gates = { round: new ParticipationResponseGate(), entries: new ParticipationResponseGate(), transaction: new ParticipationResponseGate() };
  constructor(private readonly transport: LocalTransport) {}
  snapshot = () => this.#state;
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #set(patch: Partial<LocalViewState>) {
    if (!this.#active) return;
    this.#state = Object.freeze({ ...this.#state, ...patch }); this.#listeners.forEach(listener => listener());
  }
  #invalidate() { this.#epoch = {}; Object.values(this.#gates).forEach(gate => gate.invalidate()); }
  #id() { return 'view-' + crypto.randomUUID(); }
  #end(notice: string | null) {
    this.#invalidate();
    this.#set({ status: 'disconnected', session: null, accountId: '', notice, round: idle(), entries: idle(), transaction: idle(), leaderboard: idle() });
  }
  async #call(body: Record<string, unknown>) {
    const requestId = this.#id(); return parseLocalReply(await this.transport({ ...body, requestId }), requestId);
  }
  start() { this.#active = true; void this.restore(); }
  stop() {
    if (this.#state.session && this.#viewId && this.#queryId) {
      void this.#call({ op: 'release', accountId: this.#state.accountId, viewId: this.#viewId, queryId: this.#queryId }).catch(() => {});
    }
    this.#invalidate(); this.#active = false;
  }
  async restore() {
    if (!this.#active || this.#state.status === 'disconnecting') return;
    this.#invalidate(); const epoch = this.#epoch;
    this.#set({ ...initial() });
    try {
      const reply = await this.#call({ op: 'session' });
      if (!this.#active || epoch !== this.#epoch) return;
      if (!reply.ok) { this.#end(reply.code === 'AUTH_REQUIRED' ? null : messages[reply.code]); return; }
      this.#connected(parseLocalSession(reply.data));
    } catch { if (this.#active && epoch === this.#epoch) this.#end('Start the local read-only service before connecting a test account.'); }
  }
  async connect(accessCode: string) {
    if (!this.#active || this.#state.status === 'disconnecting') return;
    this.#invalidate(); const epoch = this.#epoch;
    this.#set({ status: 'connecting', notice: null, session: null, accountId: '', round: idle(), entries: idle(), transaction: idle(), leaderboard: idle() });
    try {
      const reply = await this.#call({ op: 'connect', accessCode });
      if (!this.#active || epoch !== this.#epoch) return;
      if (!reply.ok) { this.#end(messages[reply.code]); return; }
      this.#connected(parseLocalSession(reply.data));
    } catch { if (this.#active && epoch === this.#epoch) this.#end(unknownFailure); }
  }
  #connected(session: LocalSession) {
    this.#set({ status: 'connected', session, notice: null });
    this.selectAccount(session.accounts[0].accountId);
  }
  selectAccount(accountId: string) {
    const session = this.#state.session;
    if (!session || !session.accounts.some(account => account.accountId === accountId)) return;
    this.#invalidate();
    this.#set({ accountId, notice: null, round: idle(), entries: idle(), transaction: idle(), leaderboard: idle() });
    this.refresh();
  }
  refresh() {
    if (!this.#state.session) return;
    this.#gates.transaction.invalidate(); this.#set({ transaction: idle() });
    void this.readRound(); void this.readEntries(); void this.readLeaderboard();
  }
  #context() {
    const session = this.#state.session, viewer = session?.accounts.find(account => account.accountId === this.#state.accountId);
    if (!session || !viewer) throw new Error('No active account.');
    return { session, viewer, scope: session.scope, accountId: viewer.accountId };
  }
  async readRound() {
    if (!this.#active || !this.#state.session) return;
    const { viewer, scope, accountId } = this.#context();
    await this.#read('round', { kind: 'round', requestId: this.#id(), viewer, scope }, { op: 'round', accountId });
  }
  async readLeaderboard() {
    if (!this.#active || !this.#state.session) return;
    const { session, accountId } = this.#context(), epoch = this.#epoch, attempt = {};
    this.#boardAttempt = attempt; this.#set({ leaderboard: loading() });
    const current = () => this.#active && epoch === this.#epoch && attempt === this.#boardAttempt;
    try {
      const reply = await this.#call({ op: 'leaderboard', accountId });
      if (!current()) return;
      if (!reply.ok) {
        if (reply.code === 'AUTH_REQUIRED') this.#end(messages.AUTH_REQUIRED);
        else this.#set({ leaderboard: failure(messages[reply.code]) });
        return;
      }
      const value = parseLocalLeaderboard(reply.data, session);
      this.#set({ leaderboard: Object.freeze({ phase: 'ready', value, message: null }) });
    } catch { if (current()) this.#set({ leaderboard: failure(unknownFailure) }); }
  }
  async readEntries(next = false) {
    if (!this.#active || !this.#state.session) return;
    const { session, viewer, scope, accountId } = this.#context();
    const previous = next ? this.#state.entries.value ?? undefined : undefined;
    if (next && !previous?.page.nextCursor) return;
    this.#viewId ||= this.#id();
    if (!next) this.#queryId = this.#id();
    const cursor = previous?.page.nextCursor ?? null;
    await this.#read('entries', { kind: 'entries', requestId: this.#id(), viewer, scope, round: session.round, asset: session.asset,
      sort: 'source-asc', pageSize: session.pageSize, cursor }, { op: 'entries', accountId, viewId: this.#viewId, queryId: this.#queryId, cursor }, previous);
  }
  async readTransaction(transactionId: string) {
    if (!this.#active || !this.#state.session) return;
    this.#gates.transaction.invalidate();
    const { session, viewer, scope, accountId } = this.#context();
    try {
      await this.#read('transaction', { kind: 'transaction', requestId: this.#id(), viewer, scope, round: session.round, asset: session.asset,
        transaction: { kind: 'mock-transaction', scope, id: transactionId } }, { op: 'transaction', accountId, transactionId });
    } catch { this.#set({ transaction: failure(messages.INVALID_REQUEST) }); }
  }
  async #read(resource: Resource, request: ParticipationViewRequest, body: Record<string, unknown>, previous?: ParticipationPage) {
    const gate = this.#gates[resource], ticket = gate.begin(request, previous), epoch = this.#epoch;
    this.#set({ [resource]: loading() });
    try {
      const reply = parseLocalReply(await this.transport({ ...body, requestId: request.requestId }), request.requestId);
      if (!this.#active || epoch !== this.#epoch) return;
      if (!reply.ok) {
        if (gate.receiveTransportFailure(ticket).kind === 'ignored') return;
        if (reply.code === 'AUTH_REQUIRED') this.#end(messages.AUTH_REQUIRED);
        else this.#set({ [resource]: failure(messages[reply.code]) });
        return;
      }
      const accepted = gate.receive(ticket, reply.data);
      if (accepted.kind === 'ignored') return;
      if (accepted.kind !== 'accepted') { gate.cancel(ticket); this.#set({ [resource]: failure(unknownFailure) }); return; }
      if (accepted.resource === 'round') {
        const session = this.#state.session!;
        if (!sameClientValue(accepted.value.round.ref, session.round) || !sameClientValue(accepted.value.round.asset, session.asset)) {
          this.#set({ round: failure(unknownFailure) }); return;
        }
        this.#set({ round: Object.freeze({ phase: 'ready', value: accepted.value, message: null }) });
      } else if (accepted.resource === 'entries') {
        this.#set({ entries: Object.freeze({ phase: 'ready', value: accepted.value, message: null }) });
      } else this.#set({ transaction: Object.freeze({ phase: 'ready', value: accepted.value, message: null }) });
    } catch {
      if (this.#active && epoch === this.#epoch && gate.receiveTransportFailure(ticket).kind !== 'ignored') this.#set({ [resource]: failure(unknownFailure) });
    }
  }
  async disconnect() {
    if (!this.#active || this.#state.status === 'disconnecting') return;
    this.#end(null); const epoch = this.#epoch;
    this.#set({ status: 'disconnecting' });
    try {
      const reply = await this.#call({ op: 'disconnect' });
      if (!this.#active || epoch !== this.#epoch) return;
      this.#set({ status: 'disconnected', notice: !reply.ok && reply.code !== 'AUTH_REQUIRED' ? 'Disconnection could not be confirmed. Please disconnect again.' : null });
    } catch { if (this.#active && epoch === this.#epoch) this.#set({ status: 'disconnected', notice: 'Disconnection could not be confirmed. Please disconnect again.' }); }
  }
}
export const browserLocalTransport: LocalTransport = async body => {
  const response = await fetch('/local-sim/api', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Local-View': '1' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error('Invalid local response.');
  if (!response.body) throw new Error('Missing local response.');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > 65536) { await reader.cancel(); throw new Error('Local response too large.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const combined = new Uint8Array(bytes); let offset = 0;
  for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(combined));
};
