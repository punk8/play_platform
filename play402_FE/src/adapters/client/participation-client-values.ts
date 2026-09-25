import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { localRound, mockTransaction, parseSimulatedAsset, virtualAccount } from '../../modules/foundation/references';
import { parseAtoms, parseTicketCount } from '../../modules/foundation/money';
import { FoundationError, invalid, record } from '../../modules/foundation/validation';

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
/** Browser-only bounded plain JSON copy. No hashing, storage, transport or authenticity claim. */
export function copyParticipationJson(input: unknown): Json {
  let nodes = 0, bytes = 0;
  const ancestors = new Set<object>(), encoder = new TextEncoder();
  function charge(text: string) { bytes += encoder.encode(text).length; if (bytes > 65536) invalid('client payload size'); }
  function visit(value: unknown, depth: number): Json {
    if (++nodes > 10000 || depth > 16) return invalid('client payload limits');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      if (typeof value === 'string' && value.length > 65536) return invalid('client string size');
      charge(JSON.stringify(value)); return value;
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) return invalid('client number');
      charge(JSON.stringify(value)); return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value !== 'object' || ancestors.has(value)) return invalid('client JSON');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > 10000 || Reflect.ownKeys(value).length !== value.length + 1) return invalid('client array');
        charge('[]'); const items: Json[] = [];
        for (let index = 0; index < value.length; index++) {
          const slot = Object.getOwnPropertyDescriptor(value, String(index));
          if (!slot || !slot.enumerable || !('value' in slot)) return invalid('client array slot');
          if (index) charge(','); items.push(visit(slot.value, depth + 1));
        }
        return Object.freeze(items);
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return invalid('client object');
      const keys = Reflect.ownKeys(value);
      if (keys.length > 10000 || keys.some(key => typeof key !== 'string')) return invalid('client object keys');
      charge('{}');
      const entries = (keys as string[]).sort().map((key, index) => {
        const slot = Object.getOwnPropertyDescriptor(value, key);
        if (!slot || !slot.enumerable || !('value' in slot)) return invalid('client property');
        if (key.length > 65536) return invalid('client key size');
        if (index) charge(','); charge(JSON.stringify(key) + ':');
        return [key, visit(slot.value, depth + 1)] as const;
      });
      return Object.freeze(Object.fromEntries(entries));
    } finally { ancestors.delete(value); }
  }
  return visit(input, 0);
}
export function sameClientValue(a: unknown, b: unknown) { return JSON.stringify(copyParticipationJson(a)) === JSON.stringify(copyParticipationJson(b)); }
export function clientScopeMatch(expected: ScenarioScope, actual: ScenarioScope) {
  if (scenarioKey(expected) !== scenarioKey(actual)) throw new FoundationError('CONTEXT_MISMATCH', 'Client data belongs to another scenario.');
}
export function clientAccount(input: unknown) {
  const data = record(input, ['kind', 'scope', 'accountId'], 'client account');
  if (data.kind !== 'virtual-account') return invalid('client account kind');
  return virtualAccount(parseScenarioScope(data.scope), data.accountId);
}
export function clientRound(input: unknown) {
  const data = record(input, ['kind', 'scope', 'roundId', 'ruleVersion'], 'client round');
  if (data.kind !== 'round') return invalid('client round kind');
  return localRound(parseScenarioScope(data.scope), data.roundId, data.ruleVersion);
}
export function clientTransaction(input: unknown) {
  const data = record(input, ['kind', 'scope', 'id'], 'client transaction');
  if (data.kind !== 'mock-transaction') return invalid('client transaction kind');
  return mockTransaction(parseScenarioScope(data.scope), data.id);
}
export function clientBinding(input: unknown) {
  const data = record(copyParticipationJson(input), ['round', 'asset'], 'client binding');
  const round = clientRound(data.round), asset = parseSimulatedAsset(data.asset);
  clientScopeMatch(round.scope, asset.scope);
  return Object.freeze({ round, asset });
}
export function clientAmount(input: unknown, positive = false) {
  // Bound before BigInt conversion, also when this helper is called independently.
  if (typeof input !== 'string' || input.length > 65536) return invalid('client amount');
  return (positive ? parseTicketCount(input) : parseAtoms(input)).toString();
}
export const clientUnit = (decimals: number) => BigInt(10) ** BigInt(decimals);
