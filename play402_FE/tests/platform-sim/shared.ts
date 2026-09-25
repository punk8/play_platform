/**
 * Shared validation and integer arithmetic for the platform economic simulator (K0-3).
 *
 * Every amount is a canonical unsigned decimal string on the wire and a bigint inside. Nothing here reads a
 * clock, the network or randomness, and nothing uses floating point: the tables this produces are cited in
 * design documents and must be reproducible by anyone from the same parameter file.
 */
import { atomsToDecimal } from '../../src/modules/foundation/money';

export const SIMULATOR_VERSION = 'platform-sim-v0.4-20260917';
export const DESIGN_VERSION = 'playpot-technical-plan-v0.4-20260917';
export const V13_RULES_VERSION = 'playpot-v1.3-20260909';
export const BPS = BigInt(10000);
export const MAX_GRID_ROWS = 2000;
export const MAX_LIST = 64;

export type SimulatorErrorCode =
  | 'INVALID_SIMULATOR_INPUT'
  | 'UNSUPPORTED_DESIGN_VERSION'
  | 'UNSUPPORTED_RULES_VERSION'
  | 'GRID_TOO_LARGE';

export class PlatformSimulatorError extends Error {
  constructor(public readonly code: SimulatorErrorCode, message: string) {
    super(message);
    this.name = 'PlatformSimulatorError';
  }
}

/** Fixed ASCII messages: the input is never echoed. */
export function invalid(field: string): never {
  throw new PlatformSimulatorError('INVALID_SIMULATOR_INPUT', `Invalid ${field}.`);
}

export function requireDesignVersion(value: unknown): void {
  if (value !== DESIGN_VERSION) throw new PlatformSimulatorError('UNSUPPORTED_DESIGN_VERSION', 'Unsupported design version.');
}

export function requireRulesVersion(value: unknown): void {
  if (value !== V13_RULES_VERSION) throw new PlatformSimulatorError('UNSUPPORTED_RULES_VERSION', 'Unsupported rules version.');
}

/** A plain object with exactly `fields` as own data properties, every one present. */
export function exact(input: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return invalid(label);
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return invalid(label);
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length) return invalid(label);
  for (const key of keys) {
    if (typeof key !== 'string' || !fields.includes(key)) return invalid(label);
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !('value' in descriptor)) return invalid(label);
  }
  return input as Record<string, unknown>;
}

export function atoms(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return invalid(field);
  return BigInt(value);
}

export function positiveAtoms(value: unknown, field: string): bigint {
  const parsed = atoms(value, field);
  if (parsed === BigInt(0)) return invalid(field);
  return parsed;
}

/** A nullable amount: `null` or `'0'` both mean "not available". */
export function optionalAtoms(value: unknown, field: string): bigint | null {
  if (value === null) return null;
  const parsed = atoms(value, field);
  return parsed === BigInt(0) ? null : parsed;
}

export function count(value: unknown, field: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) return invalid(field);
  return value;
}

export function bps(value: unknown, field: string): bigint {
  return BigInt(count(value, field, 10000));
}

export function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return invalid(field);
  return value;
}

export function label(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || !/^[\x20-\x7e]+$/.test(value)) return invalid(field);
  return value;
}

export function list<T>(value: unknown, field: string, parse: (item: unknown, index: number) => T, min = 1): readonly T[] {
  if (!Array.isArray(value) || value.length < min || value.length > MAX_LIST) return invalid(field);
  return Object.freeze(value.map((item, index) => parse(item, index)));
}

export function gridSize(...axes: readonly (readonly unknown[])[]): void {
  let rows = 1;
  for (const axis of axes) rows *= axis.length;
  if (rows > MAX_GRID_ROWS) throw new PlatformSimulatorError('GRID_TOO_LARGE', 'The parameter grid is too large.');
}

/** floor(a * b / d); the denominator must be positive. */
export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (d <= BigInt(0)) return invalid('denominator');
  return (a * b) / d;
}

export function minOf(first: bigint, ...rest: readonly bigint[]): bigint {
  let smallest = first;
  for (const value of rest) if (value < smallest) smallest = value;
  return smallest;
}

export function maxOf(first: bigint, ...rest: readonly bigint[]): bigint {
  let largest = first;
  for (const value of rest) if (value > largest) largest = value;
  return largest;
}

/** floor(10000 * num / den) as a string, or null when the denominator is zero. */
export function ratioBps(num: bigint, den: bigint): string | null {
  if (den === BigInt(0)) return null;
  return ((num * BPS) / den).toString();
}

/** Integer division for safe-integer counts without floating point. */
export function floorDiv(value: number, divisor: number): number {
  if (divisor <= 0) return invalid('divisor');
  return (value - (value % divisor)) / divisor;
}

export function decimal(value: bigint | string, decimals: number): string {
  return atomsToDecimal(typeof value === 'string' ? value : value.toString(), decimals);
}

/** Basis points rendered as a percentage with two places, e.g. 400 -> '4.00%'. */
export function percent(value: bigint | string | null): string {
  if (value === null) return 'n/a';
  const parsed = typeof value === 'string' ? BigInt(value) : value;
  const whole = parsed / BigInt(100);
  const fraction = (parsed % BigInt(100)).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}%`;
}

export function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) freezeDeep((value as Record<string, unknown>)[key]);
  }
  return value;
}
