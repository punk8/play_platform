/** Internal value validation, not authentication or a public API error handler. */
export type FoundationErrorCode =
  | 'INVALID_INPUT' | 'UNSUPPORTED_SCHEMA' | 'CONTEXT_MISMATCH'
  | 'ASSET_MISMATCH' | 'INSUFFICIENT_AMOUNT';

export class FoundationError extends Error {
  constructor(public readonly code: FoundationErrorCode, message: string) {
    super(message);
    this.name = 'FoundationError';
  }
}

export function invalid(field: string): never {
  // Do not echo input values, which may contain credentials or arbitrary content.
  throw new FoundationError('INVALID_INPUT', `Invalid ${field}.`);
}

export function record(value: unknown, fields: readonly string[], field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid(field);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid(field);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !fields.includes(key)) return invalid(field);
    if (!('value' in Object.getOwnPropertyDescriptor(value, key)!)) return invalid(field);
  }
  return value as Record<string, unknown>;
}

/** Opaque internal identifiers; not a nickname, address or product limit. */
export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() !== value ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) return invalid(field);
  return value;
}

export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 ||
      value.trim() !== value || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    return invalid(field);
  }
  return value;
}

export function revision(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid(field);
  return value;
}

export function decimals(value: unknown): number {
  const parsed = revision(value, 'decimals');
  // Representation bound for an EVM-compatible decimal field, not an asset choice.
  if (parsed > 255) return invalid('decimals');
  return parsed;
}

export function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return invalid(field);
  return value;
}

export function identifiers(value: unknown, field: string, allowEmpty = true): readonly string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) return invalid(field);
  // Array.from visits sparse slots as undefined, so holes cannot evade validation.
  const parsed = Array.from(value, (item) => identifier(item, field));
  if (new Set(parsed).size !== parsed.length) return invalid(field);
  return Object.freeze(parsed);
}
