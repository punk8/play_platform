import { createHash } from 'node:crypto';
import { copyDiagnosticJson, parseDiagnosticLimits, DiagnosticCapacityError,
  type DiagnosticLimits, type JsonValue } from '../../adapters/index-source-diagnostics/values';
import { parseScenarioScope, scenarioKey } from '../../modules/foundation/context';
import { localRound, parseSimulatedAsset, virtualAccount } from '../../modules/foundation/references';
import { identifier } from '../../modules/foundation/validation';
import { fail } from './errors';

const representationCaps = Object.freeze({ maxBytes: 65536, maxNodes: 10000, maxDepth: 16, maxRows: 10000 });

export function fields(value: unknown, names: readonly string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail('invalid', 'invalid-input');
  const keys = Object.keys(value);
  if (keys.length !== names.length || keys.some(key => !names.includes(key))) return fail('invalid', 'invalid-input');
  return value as Record<string, unknown>;
}

export function count(value: unknown, ceiling: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fail('invalid', 'invalid-capacity');
  if (value > ceiling) return fail('capacity', 'input-capacity');
  return value;
}

export function safeId(value: unknown) {
  try { return identifier(value, 'fixed view identifier'); }
  catch { return fail('invalid', 'invalid-identifier'); }
}

export function copyInput(input: unknown, limits: DiagnosticLimits = representationCaps): JsonValue {
  try { return copyDiagnosticJson(input, { maxBytes: limits.maxBytes, maxNodes: limits.maxNodes,
    maxDepth: limits.maxDepth, maxRows: limits.maxRows }); }
  catch (error) {
    // The shared copier already replaces arbitrary thrown values with its own safe errors.
    return error instanceof DiagnosticCapacityError ? fail('capacity', 'input-capacity') : fail('invalid', 'invalid-input');
  }
}

function parseLimits(value: unknown) {
  const data = fields(value, ['maxBytes', 'maxNodes', 'maxDepth', 'maxRows', 'maxPages', 'maxRowsPerPage']);
  const base = parseDiagnosticLimits({ maxBytes: data.maxBytes, maxNodes: data.maxNodes,
    maxDepth: data.maxDepth, maxRows: data.maxRows });
  return Object.freeze({ ...base, maxPages: count(data.maxPages, 10000), maxRowsPerPage: count(data.maxRowsPerPage, 10000) });
}

function parseQuery(value: unknown, maxRowsPerPage: number) {
  const data = fields(value, ['scope', 'viewer', 'round', 'asset', 'resource', 'sort', 'pageSize']);
  const scope = parseScenarioScope(data.scope);
  const viewer = fields(data.viewer, ['kind', 'scope', 'accountId']);
  const round = fields(data.round, ['kind', 'scope', 'roundId', 'ruleVersion']);
  if (viewer.kind !== 'virtual-account' || round.kind !== 'round' ||
      data.resource !== 'participation-history' || data.sort !== 'source-asc') return fail('invalid', 'invalid-query');
  const account = virtualAccount(parseScenarioScope(viewer.scope), viewer.accountId);
  const roundRef = localRound(parseScenarioScope(round.scope), round.roundId, round.ruleVersion);
  const asset = parseSimulatedAsset(data.asset);
  if ([account.scope, roundRef.scope, asset.scope].some(value => scenarioKey(value) !== scenarioKey(scope))) {
    return fail('binding-mismatch', 'query-binding');
  }
  count(data.pageSize, maxRowsPerPage);
  return value as Readonly<{ scope: typeof scope; viewer: typeof account; round: typeof roundRef;
    asset: typeof asset; resource: 'participation-history'; sort: 'source-asc'; pageSize: number }>;
}

function parseSource(value: unknown) {
  const data = fields(value, ['sourceId', 'deploymentId', 'modelVersion', 'queryKey']);
  for (const field of Object.keys(data)) safeId(data[field]);
  return value as Readonly<{ sourceId: string; deploymentId: string; modelVersion: string; queryKey: string }>;
}

function parseConfig(input: unknown) {
  const data = fields(copyInput(input), ['realmId', 'queries', 'limits', 'maxEncodedBytes', 'maxGrants', 'maxViewsPerGrant', 'maxStateBytes']);
  const realmId = safeId(data.realmId), limits = parseLimits(data.limits);
  if (!Array.isArray(data.queries) || !data.queries.length) return fail('invalid', 'invalid-queries');
  count(data.queries.length, 10000);
  const ids = new Set<string>();
  let scopeKey: string | undefined;
  const queries = Object.freeze(data.queries.map(value => {
    const profile = fields(value, ['queryId', 'query', 'source']), queryId = safeId(profile.queryId);
    if (ids.has(queryId)) return fail('invalid', 'duplicate-query');
    ids.add(queryId);
    const query = parseQuery(profile.query, limits.maxRowsPerPage), key = scenarioKey(query.scope);
    if (scopeKey !== undefined && scopeKey !== key) return fail('binding-mismatch', 'query-scope');
    scopeKey = key;
    return Object.freeze({ queryId, query, source: parseSource(profile.source) });
  }));
  return Object.freeze({ realmId, queries, limits,
    maxEncodedBytes: count(data.maxEncodedBytes, 131072), maxGrants: count(data.maxGrants, 10000),
    maxViewsPerGrant: count(data.maxViewsPerGrant, 10000), maxStateBytes: count(data.maxStateBytes, 16777216) });
}

export type FixedViewConfig = ReturnType<typeof parseConfig>;
export type FixedViewBinding = Readonly<{ config: FixedViewConfig; digest: string }>;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function createFixedViewBinding(config: unknown): FixedViewBinding {
  try {
    const normalized = parseConfig(config);
    return Object.freeze({ config: normalized, digest: digest(JSON.stringify(normalized)) });
  } catch { throw new Error('Invalid fixed participation view configuration.'); }
}

export function matchingBinding(candidate: FixedViewBinding, binding: FixedViewBinding) {
  try {
    const keys = Reflect.ownKeys(candidate);
    if (keys.length !== 2 || !keys.includes('config') || !keys.includes('digest')) throw new Error();
    const config = Object.getOwnPropertyDescriptor(candidate, 'config');
    const fingerprint = Object.getOwnPropertyDescriptor(candidate, 'digest');
    if (!config?.enumerable || !fingerprint?.enumerable || !('value' in config) || !('value' in fingerprint)) throw new Error();
    const normalized = createFixedViewBinding(config.value);
    if (fingerprint.value !== binding.digest || normalized.digest !== binding.digest ||
        JSON.stringify(normalized.config) !== JSON.stringify(binding.config)) throw new Error();
  } catch { return fail('binding-mismatch', 'configuration-binding'); }
}
