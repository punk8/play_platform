import { createHash } from 'node:crypto';
import { scenarioKey } from '../../modules/foundation/context';
import { identifier, record, revision } from '../../modules/foundation/validation';
import { arrayValues } from '../../adapters/mock/values';
import { parseLocalSession, type LocalSession } from '../../adapters/client/local-view-wire';
import { sameClientValue } from '../../adapters/client/participation-client-values';
import { orderedParticipationRows, parseParticipationPage, type ParticipationPage } from '../../adapters/client/participation-view-contract';
import { failView } from '../local-view/service';

export type AccessLimits = Readonly<{
  maxSessions: number; maxViews: number; maxPages: number;
  maxSnapshotBytes: number; maxStateBytes: number;
}>;
export type AccessBinding = Readonly<{ key: string; digest: string; metadata: LocalSession; limits: AccessLimits }>;
export type AccessSlot = { viewId: string; queryId: string; accountId: string; generation: string; pages: ParticipationPage[] | null };
export type AccessGrant = { tokenDigest: string; slots: AccessSlot[] };
export type AccessState = { schemaVersion: 1; grants: AccessGrant[] };
export interface AccessStore {
  transact<T>(binding: AccessBinding, work: (state: AccessState) => T): Promise<T>;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const corrupt = (): never => { throw new Error('Invalid local read access state.'); };
const capacity = (): never => failView('CAPACITY', 503);
const hex = (value: unknown): string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : corrupt();
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Capacities are explicit local configuration, not inferred product limits or expiration. */
export function createAccessBinding(metadata: unknown, accessCode: string, settings: unknown): AccessBinding {
  const session = parseLocalSession(metadata);
  if (!/^[a-f0-9]{64}$/.test(accessCode)) throw new Error('Invalid local connection code.');
  const config = record(settings, ['realmId', 'limits'], 'read access settings');
  const realmId = identifier(config.realmId, 'read access realm');
  const fields = ['maxSessions', 'maxViews', 'maxPages', 'maxSnapshotBytes', 'maxStateBytes'] as const;
  const raw = record(config.limits, fields, 'read access limits');
  const values = fields.map(field => {
    const value = revision(raw[field], field);
    // Array and byte bounds protect the local JSON representation, not business volume.
    if (!value || value > (field.endsWith('Bytes') ? 16 * 1024 * 1024 : 10000)) throw new Error('Invalid local read access capacity.');
    return value;
  });
  const limits: AccessLimits = Object.freeze({ maxSessions: values[0], maxViews: values[1], maxPages: values[2],
    maxSnapshotBytes: values[3], maxStateBytes: values[4] });
  const key = JSON.stringify(['local-read-access-v1', realmId, scenarioKey(session.scope)]);
  return Object.freeze({ key, metadata: session, limits,
    digest: digest(JSON.stringify([key, session, limits, digest('local-read-access-code-v1:' + accessCode)])) });
}

/** Validate every page and the full chain before publishing or recovering a fixed view. */
export function validateAccessPages(input: unknown, accountId: string, binding: AccessBinding): ParticipationPage[] {
  const raw = arrayValues(input);
  if (!raw.length) return corrupt();
  if (raw.length > binding.limits.maxPages) return capacity();
  const viewer = binding.metadata.accounts.find(account => account.accountId === accountId);
  if (!viewer) return corrupt();
  let pageBytes = 2;
  const pages = raw.map((page, index) => {
    const parsed = parseParticipationPage(page, { round: binding.metadata.round, asset: binding.metadata.asset });
    pageBytes += bytes(parsed) + (index ? 1 : 0);
    if (pageBytes > binding.limits.maxSnapshotBytes) return capacity();
    return parsed;
  });
  const first = pages[0], events = new Set<string>(), transactions = new Set<string>(), cursors = new Set<string>();
  let offset = 0;
  const rows: ParticipationPage['items'][number][] = [];
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    if (!sameClientValue(page.query, { scope: binding.metadata.scope, viewer, sort: 'source-asc', pageSize: binding.metadata.pageSize }) ||
        !sameClientValue(page.snapshot, first.snapshot) || page.requestId !== first.requestId ||
        page.page.total !== first.page.total || page.page.offset !== offset || cursors.has(page.page.cursor) ||
        (index > 0 && pages[index - 1].page.nextCursor !== page.page.cursor) ||
        (index === pages.length - 1) !== (page.page.nextCursor === null)) return corrupt();
    cursors.add(page.page.cursor);
    for (const row of page.items) {
      if (events.has(row.eventId) || transactions.has(row.transactionId)) return corrupt();
      events.add(row.eventId); transactions.add(row.transactionId); rows.push(row);
    }
    offset += page.items.length;
  }
  if (offset !== first.page.total) return corrupt();
  orderedParticipationRows(rows, 'source-asc');
  return pages;
}

function normalizedState(input: unknown, binding: AccessBinding): AccessState {
  const data = record(input, ['schemaVersion', 'grants'], 'read access state');
  if (data.schemaVersion !== 1) return corrupt();
  const rawGrants = arrayValues(data.grants);
  if (rawGrants.length > binding.limits.maxSessions) return capacity();
  const tokens = new Set<string>();
  let stateBytes = 0;
  const grants = rawGrants.map(raw => {
    const grant = record(raw, ['tokenDigest', 'slots'], 'read access grant');
    const tokenDigest = hex(grant.tokenDigest);
    if (tokens.has(tokenDigest)) return corrupt();
    tokens.add(tokenDigest);
    const rawSlots = arrayValues(grant.slots);
    if (rawSlots.length > binding.limits.maxViews) return capacity();
    const views = new Set<string>(), generations = new Set<string>();
    const slots = rawSlots.map(rawSlot => {
      const slot = record(rawSlot, ['viewId', 'queryId', 'accountId', 'generation', 'pages'], 'read access slot');
      const viewId = identifier(slot.viewId, 'viewId'), queryId = identifier(slot.queryId, 'queryId');
      const accountId = identifier(slot.accountId, 'accountId'), generation = identifier(slot.generation, 'generation');
      if (views.has(viewId) || generations.has(generation) || !binding.metadata.accounts.some(a => a.accountId === accountId)) return corrupt();
      views.add(viewId); generations.add(generation);
      const parsed = { viewId, queryId, accountId, generation, pages: slot.pages === null ? null : validateAccessPages(slot.pages, accountId, binding) };
      stateBytes += bytes(parsed);
      if (stateBytes > binding.limits.maxStateBytes) return capacity();
      return parsed;
    });
    return { tokenDigest, slots };
  });
  return { schemaVersion: 1, grants };
}
function serialized(state: AccessState, binding: AccessBinding) {
  const checksum = digest(JSON.stringify([binding.key, binding.digest, state]));
  const json = JSON.stringify({ ...state, checksum });
  if (Buffer.byteLength(json, 'utf8') > binding.limits.maxStateBytes) return capacity();
  return json;
}

export function encodeAccessState(state: AccessState, binding: AccessBinding): string {
  return serialized(normalizedState(state, binding), binding);
}

/** Storage corruption never becomes a user-input error or silently replaces persisted state. */
export function decodeAccessState(input: unknown, binding: AccessBinding): AccessState {
  if (input === null) return { schemaVersion: 1, grants: [] };
  try {
    const data = record(input, ['schemaVersion', 'grants', 'checksum'], 'stored read access state');
    const checksum = hex(data.checksum);
    const state = normalizedState({ schemaVersion: data.schemaVersion, grants: data.grants }, binding);
    const encoded = serialized(state, binding);
    if (JSON.parse(encoded).checksum !== checksum) return corrupt();
    return state;
  } catch { return corrupt(); }
}
