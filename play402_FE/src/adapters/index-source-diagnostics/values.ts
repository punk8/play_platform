const capacityFailures = new WeakSet<object>();

export class DiagnosticCapacityError extends Error {
  constructor() {
    super('Diagnostic input exceeds the configured capacity.');
    this.name = 'DiagnosticCapacityError';
    capacityFailures.add(this);
  }
}

export class DiagnosticInputError extends Error {
  constructor() {
    super('Diagnostic input is invalid.');
    this.name = 'DiagnosticInputError';
  }
}

export type DiagnosticLimits = Readonly<{
  maxBytes: number;
  maxNodes: number;
  maxDepth: number;
  maxRows: number;
}>;

export type JsonValue = null | boolean | number | string |
  readonly JsonValue[] | { readonly [key: string]: JsonValue };

const representationCaps: DiagnosticLimits = Object.freeze({
  maxBytes: 65536,
  maxNodes: 10000,
  maxDepth: 16,
  maxRows: 10000,
});

const limitFields = Object.freeze(['maxBytes', 'maxNodes', 'maxDepth', 'maxRows'] as const);

function invalid(): never { throw new DiagnosticInputError(); }
function capacity(): never { throw new DiagnosticCapacityError(); }

function safeFailure(error: unknown): never {
  // Weak membership checks do not inspect a thrown proxy's prototype or properties.
  if (typeof error === 'object' && error !== null && capacityFailures.has(error)) return capacity();
  // Reflection failures must not expose arbitrary input or proxy error messages.
  return invalid();
}

/** Explicit representation budgets, not product defaults or provider settings. */
export function parseDiagnosticLimits(input: unknown): DiagnosticLimits {
  try {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return invalid();
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return invalid();
    const keys = Reflect.ownKeys(input);
    if (keys.length !== limitFields.length ||
        keys.some(key => typeof key !== 'string' || !limitFields.some(field => field === key))) return invalid();
    const output = {} as Record<(typeof limitFields)[number], number>;
    for (const field of limitFields) {
      const slot = Object.getOwnPropertyDescriptor(input, field);
      if (!slot || !slot.enumerable || !('value' in slot)) return invalid();
      const value: unknown = slot.value;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return invalid();
      if (value > representationCaps[field]) return capacity();
      output[field] = value;
    }
    return Object.freeze(output);
  } catch (error) { return safeFailure(error); }
}

/** Bounded data-only copy; row-list semantics are checked by the diagnostic parser. */
export function copyDiagnosticJson(input: unknown, limits: DiagnosticLimits): JsonValue {
  const budget = parseDiagnosticLimits(limits);
  let nodes = 0, bytes = 0;
  const ancestors = new Set<object>();
  const encoder = new TextEncoder();

  function charge(text: string): void {
    bytes += encoder.encode(text).length;
    if (bytes > budget.maxBytes) capacity();
  }

  function chargeString(value: string): void {
    // UTF-16 length is a lower bound on JSON UTF-8 length, before any encoding allocation.
    if (value.length > budget.maxBytes - bytes) capacity();
    charge(JSON.stringify(value));
  }

  function visit(value: unknown, depth: number): JsonValue {
    if (++nodes > budget.maxNodes || depth > budget.maxDepth) return capacity();
    if (value === null || typeof value === 'boolean') {
      charge(JSON.stringify(value));
      return value;
    }
    if (typeof value === 'string') {
      chargeString(value);
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) return invalid();
      charge(JSON.stringify(value));
      return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value !== 'object' || ancestors.has(value)) return invalid();
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) return invalid();
        const lengthSlot = Object.getOwnPropertyDescriptor(value, 'length');
        if (!lengthSlot || lengthSlot.enumerable || !('value' in lengthSlot) ||
            !Number.isSafeInteger(lengthSlot.value) || lengthSlot.value < 0) return invalid();
        const length: number = lengthSlot.value;
        if (length > budget.maxNodes - nodes) return capacity();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== length + 1) return invalid();
        charge('[]');
        const items: JsonValue[] = [];
        for (let index = 0; index < length; index++) {
          const slot = Object.getOwnPropertyDescriptor(value, String(index));
          if (!slot || !slot.enumerable || !('value' in slot)) return invalid();
          if (index) charge(',');
          items.push(visit(slot.value, depth + 1));
        }
        return Object.freeze(items);
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return invalid();
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some(key => typeof key !== 'string')) return invalid();
      if (ownKeys.length > budget.maxNodes - nodes) return capacity();
      if (ownKeys.some(key => (key as string).length > budget.maxBytes - bytes)) return capacity();
      const keys = (ownKeys as string[]).sort();
      charge('{}');
      const output: Record<string, JsonValue> = {};
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        const slot = Object.getOwnPropertyDescriptor(value, key);
        if (!slot || !slot.enumerable || !('value' in slot)) return invalid();
        if (index) charge(',');
        chargeString(key);
        charge(':');
        Object.defineProperty(output, key, {
          value: visit(slot.value, depth + 1), enumerable: true, writable: false, configurable: false,
        });
      }
      return Object.freeze(output);
    } finally { ancestors.delete(value); }
  }

  try { return visit(input, 0); }
  catch (error) { return safeFailure(error); }
}
