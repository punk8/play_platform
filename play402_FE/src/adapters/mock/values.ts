import { createHash } from 'node:crypto';
import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { mockTransaction, type MockTransactionRef } from '../../modules/foundation/references';
import { FoundationError, invalid, record } from '../../modules/foundation/validation';

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type JsonSnapshot = Readonly<{ value: JsonValue; canonical: string; digest: string }>;

export class MockJournalError extends Error {
  constructor(public readonly code: 'IDEMPOTENCY_CONFLICT' | 'EVENT_CONFLICT' | 'INVALID_TRANSITION' | 'STALE_VERSION' | 'NOT_FOUND', message: string) {
    super(message);
    this.name = 'MockJournalError';
  }
}

export function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Snapshot ordinary array slots without invoking accessors or custom iterators. */
export function arrayValues(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length > 10000 || Reflect.ownKeys(value).length !== value.length + 1) return invalid('array input');
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return invalid('array slot');
    result.push(descriptor.value);
  }
  return Object.freeze(result);
}

/** Internal canonical-json-v1: safe integer numbers only; asset amounts remain strings. */
export function captureJson(input: unknown): JsonSnapshot {
  let nodes = 0;
  let bytes = 0;
  const ancestors = new Set<object>();
  function charge(encoded: string): string {
    bytes += Buffer.byteLength(encoded, 'utf8');
    if (bytes > 65536) return invalid('payload size');
    return encoded;
  }
  function visit(value: unknown, depth: number): { value: JsonValue; canonical: string } {
    if (++nodes > 10000 || depth > 16) return invalid('payload limits');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      if (typeof value === 'string' && value.length > 65536) return invalid('payload size');
      return { value, canonical: charge(JSON.stringify(value)) };
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) return invalid('payload number');
      return { value: Object.is(value, -0) ? 0 : value, canonical: charge(JSON.stringify(value)) };
    }
    if (typeof value !== 'object' || ancestors.has(value)) return invalid('JSON payload');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const slots = arrayValues(value);
        charge('[]');
        const items = slots.map((slot, index) => {
          if (index > 0) charge(',');
          return visit(slot, depth + 1);
        });
        return { value: Object.freeze(items.map((item) => item.value)), canonical: `[${items.map((item) => item.canonical).join(',')}]` };
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return invalid('payload object');
      const keys = Reflect.ownKeys(value);
      if (keys.length > 10000 || keys.some((key) => typeof key !== 'string')) return invalid('payload keys');
      charge('{}');
      const entries = (keys as string[]).sort().map((key, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!descriptor.enumerable || !('value' in descriptor)) return invalid('payload property');
        if (key.length > 65536) return invalid('payload key');
        if (index > 0) charge(',');
        charge(`${JSON.stringify(key)}:`);
        return { key, ...visit(descriptor.value, depth + 1) };
      });
      return {
        value: Object.freeze(Object.fromEntries(entries.map(({ key, value }) => [key, value]))),
        canonical: `{${entries.map(({ key, canonical }) => `${JSON.stringify(key)}:${canonical}`).join(',')}}`,
      };
    } finally {
      ancestors.delete(value);
    }
  }
  const result = visit(input, 0);
  return Object.freeze({ ...result, digest: hashText(result.canonical) });
}

export function assertScope(expected: ScenarioScope, actual: ScenarioScope): void {
  if (scenarioKey(expected) !== scenarioKey(actual)) {
    throw new FoundationError('CONTEXT_MISMATCH', 'Record belongs to a different scenario.');
  }
}

export function parseMockTransaction(value: unknown): MockTransactionRef {
  const data = record(value, ['kind', 'scope', 'id'], 'mock transaction');
  if (data.kind !== 'mock-transaction') return invalid('mock transaction kind');
  return mockTransaction(parseScenarioScope(data.scope), data.id);
}
