import { restoreParticipationCapture } from '../../adapters/index-participation-capture/index';
import type { JsonValue } from '../../adapters/index-source-diagnostics/values';
import { copyInput, fields, safeId, type FixedViewBinding, type FixedViewConfig } from './config';
import { fail } from './errors';

export type FixedViewHandle = Readonly<{ realmId: string; grantId: string; accountId: string;
  viewId: string; queryId: string; generation: number }>;
export type FixedView = { handle: FixedViewHandle; expected: JsonValue; encoded: string | null };
export type FixedViewGrant = { credentialDigest: string; grantId: string; accountId: string; views: FixedView[] };
export type FixedViewState = { schemaVersion: 1; realmId: string; bindingDigest: string; sequence: number; grants: FixedViewGrant[] };

export function nonnegative(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail('invalid', 'invalid-integer');
  return value;
}

export function nextSequence(state: FixedViewState) {
  if (state.sequence === Number.MAX_SAFE_INTEGER) return fail('capacity', 'sequence-capacity');
  return ++state.sequence;
}

function grantId(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value) ||
      !Number.isSafeInteger(Number(value))) return fail('invalid', 'invalid-grant');
  return value;
}

export function parseHandle(input: unknown): FixedViewHandle {
  const data = fields(copyInput(input), ['realmId', 'grantId', 'accountId', 'viewId', 'queryId', 'generation']);
  const generation = nonnegative(data.generation);
  if (!generation) return fail('invalid', 'invalid-generation');
  return Object.freeze({ realmId: safeId(data.realmId), grantId: grantId(data.grantId), accountId: safeId(data.accountId),
    viewId: safeId(data.viewId), queryId: safeId(data.queryId), generation });
}

export function sameHandle(left: FixedViewHandle, right: FixedViewHandle) {
  return left.realmId === right.realmId && left.grantId === right.grantId && left.accountId === right.accountId &&
    left.viewId === right.viewId && left.queryId === right.queryId && left.generation === right.generation;
}

export function bindExpected(expected: JsonValue, queryId: string, accountId: string, config: FixedViewConfig) {
  const profile = config.queries.find(value => value.queryId === queryId);
  if (!profile || profile.query.viewer.accountId !== accountId) return fail('binding-mismatch', 'query-profile');
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) return fail('invalid', 'invalid-expectation');
  const value = expected as Record<string, JsonValue>;
  if (JSON.stringify(value.query) !== JSON.stringify(profile.query) || JSON.stringify(value.source) !== JSON.stringify(profile.source)) {
    return fail('binding-mismatch', 'expected-profile');
  }
  return expected;
}

/** Separate memory-port representation bounds; these never widen the history packet copier. */
export function copyMemoryValue<T>(input: T, maxBytes: number, freeze = true): T {
  if (input === undefined) return input;
  let bytes = 0, nodes = 0;
  const seen = new Set<object>(), encoder = new TextEncoder();
  function charge(value: string) {
    bytes += encoder.encode(value).byteLength;
    if (bytes > maxBytes) return fail('capacity', 'state-capacity');
  }
  function text(value: string) {
    if (value.length > maxBytes - bytes) return fail('capacity', 'state-capacity');
    charge(JSON.stringify(value));
  }
  function visit(value: unknown, depth: number): unknown {
    if (++nodes > maxBytes || depth > 32) return fail('capacity', 'state-capacity');
    if (value === null || typeof value === 'boolean') { charge(JSON.stringify(value)); return value; }
    if (typeof value === 'string') { text(value); return value; }
    if (typeof value === 'number' && Number.isSafeInteger(value)) { charge(JSON.stringify(value)); return Object.is(value, -0) ? 0 : value; }
    if (typeof value !== 'object' || value === null || seen.has(value)) return fail('invalid', 'invalid-state-data');
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) return fail('invalid', 'invalid-state-data');
        const slot = Object.getOwnPropertyDescriptor(value, 'length');
        if (!slot || !('value' in slot) || slot.enumerable || !Number.isSafeInteger(slot.value) || slot.value < 0) {
          return fail('invalid', 'invalid-state-data');
        }
        const length: number = slot.value;
        if (length > maxBytes - nodes) return fail('capacity', 'state-capacity');
        if (Reflect.ownKeys(value).length !== length + 1) return fail('invalid', 'invalid-state-data');
        charge('[]');
        const array = [];
        for (let index = 0; index < length; index++) {
          const field = Object.getOwnPropertyDescriptor(value, String(index));
          if (!field?.enumerable || !('value' in field)) return fail('invalid', 'invalid-state-data');
          if (index) charge(',');
          array.push(visit(field.value, depth + 1));
        }
        return freeze ? Object.freeze(array) : array;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return fail('invalid', 'invalid-state-data');
      const keys = Reflect.ownKeys(value);
      if (keys.length > maxBytes - nodes) return fail('capacity', 'state-capacity');
      if (keys.some(key => typeof key !== 'string')) return fail('invalid', 'invalid-state-data');
      charge('{}');
      const output: Record<string, unknown> = {};
      for (const [index, key] of (keys as string[]).sort().entries()) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field?.enumerable || !('value' in field)) return fail('invalid', 'invalid-state-data');
        if (index) charge(',');
        text(key); charge(':');
        Object.defineProperty(output, key, { value: visit(field.value, depth + 1), enumerable: true,
          configurable: !freeze, writable: !freeze });
      }
      return freeze ? Object.freeze(output) : output;
    } finally { seen.delete(value); }
  }
  return visit(input, 0) as T;
}

function hex(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return fail('invalid', 'invalid-state-data');
  return value;
}

export function validateState(input: unknown, binding: FixedViewBinding, previousSequence = 0): FixedViewState {
  const { config } = binding;
  const data = fields(copyMemoryValue(input, config.maxStateBytes), ['schemaVersion', 'realmId', 'bindingDigest', 'sequence', 'grants']);
  if (data.schemaVersion !== 1 || data.realmId !== config.realmId || data.bindingDigest !== binding.digest) {
    return fail('binding-mismatch', 'state-binding');
  }
  const sequence = nonnegative(data.sequence);
  if (sequence < previousSequence) return fail('invalid', 'sequence-regression');
  if (!Array.isArray(data.grants)) return fail('invalid', 'invalid-state-data');
  if (data.grants.length > config.maxGrants) return fail('capacity', 'grant-capacity');
  const identities = new Set<number>(), credentials = new Set<string>();
  function identity(value: number) {
    if (!value || value > sequence || identities.has(value)) return fail('invalid', 'invalid-state-identity');
    identities.add(value);
  }
  const grants = data.grants.map(raw => {
    const grant = fields(raw, ['credentialDigest', 'grantId', 'accountId', 'views']);
    const id = grantId(grant.grantId), credentialDigest = hex(grant.credentialDigest), accountId = safeId(grant.accountId);
    identity(Number(id));
    if (credentials.has(credentialDigest) || !config.queries.some(profile => profile.query.viewer.accountId === accountId)) {
      return fail('invalid', 'invalid-state-grant');
    }
    credentials.add(credentialDigest);
    if (!Array.isArray(grant.views)) return fail('invalid', 'invalid-state-data');
    if (grant.views.length > config.maxViewsPerGrant) return fail('capacity', 'view-capacity');
    const names = new Set<string>();
    const views = grant.views.map(rawView => {
      const view = fields(rawView, ['handle', 'expected', 'encoded']), handle = parseHandle(view.handle);
      identity(handle.generation);
      if (handle.realmId !== config.realmId || handle.grantId !== id || handle.accountId !== accountId || names.has(handle.viewId)) {
        return fail('invalid', 'invalid-state-view');
      }
      names.add(handle.viewId);
      const expected = bindExpected(copyInput(view.expected, config.limits), handle.queryId, accountId, config);
      const encoded = view.encoded;
      if (encoded !== null) {
        const restored = restoreParticipationCapture(expected, encoded, config.limits, config.maxEncodedBytes);
        if (restored.status !== 'restored') return fail(restored.status === 'capacity' ? 'capacity' : 'history-rejected', 'stored-capture-rejected');
      }
      return { handle, expected, encoded: encoded as string | null };
    });
    return { credentialDigest, grantId: id, accountId, views };
  });
  const state: FixedViewState = { schemaVersion: 1, realmId: config.realmId, bindingDigest: binding.digest, sequence, grants };
  return copyMemoryValue(state, config.maxStateBytes);
}
