import { parseSimulatedAsset, referenceKey, type SimulatedAssetRef } from './references';
import { decimals as parseDecimals, FoundationError, invalid, record } from './validation';

export type Money = Readonly<{ asset: SimulatedAssetRef; amountAtoms: string }>;

/** Wire amounts are canonical unsigned integer strings. Never coerce a JS number. */
export function parseAtoms(value: unknown): bigint {
  if (typeof value !== 'string' || value.trim() !== value || !/^(0|[1-9][0-9]*)$/.test(value)) return invalid('amountAtoms');
  return BigInt(value);
}

export function parseTicketCount(value: unknown): bigint {
  const count = parseAtoms(value);
  if (count === BigInt(0)) return invalid('ticket count');
  return count;
}

/** Exact conversion, not a UI input editor. Excess decimals are rejected, never rounded. */
export function decimalToAtoms(value: unknown, precision: number): string {
  const places = parseDecimals(precision);
  if (typeof value !== 'string' || value.trim() !== value || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) return invalid('decimal amount');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > places) return invalid('decimal precision');
  return BigInt(whole + fraction.padEnd(places, '0')).toString();
}

export function atomsToDecimal(value: unknown, precision: number): string {
  const places = parseDecimals(precision);
  const atoms = parseAtoms(value).toString();
  if (places === 0) return atoms;
  const padded = atoms.padStart(places + 1, '0');
  const whole = padded.slice(0, -places);
  const fraction = padded.slice(-places).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

export function money(asset: SimulatedAssetRef, amountAtoms: unknown): Money {
  return Object.freeze({ asset: parseSimulatedAsset(asset), amountAtoms: parseAtoms(amountAtoms).toString() });
}

function parseMoney(value: Money): Money {
  const data = record(value, ['asset', 'amountAtoms'], 'money');
  return money(parseSimulatedAsset(data.asset), data.amountAtoms);
}

function operands(left: Money, right: Money): readonly [Money, Money] {
  const a = parseMoney(left);
  const b = parseMoney(right);
  if (referenceKey(a.asset) !== referenceKey(b.asset) || a.asset.decimals !== b.asset.decimals) {
    throw new FoundationError('ASSET_MISMATCH', 'Amounts must use the same scoped asset and precision.');
  }
  return [a, b];
}

export function addMoney(left: Money, right: Money): Money {
  const [a, b] = operands(left, right);
  return money(a.asset, (parseAtoms(a.amountAtoms) + parseAtoms(b.amountAtoms)).toString());
}

export function subtractMoney(left: Money, right: Money): Money {
  const [a, b] = operands(left, right);
  const difference = parseAtoms(a.amountAtoms) - parseAtoms(b.amountAtoms);
  if (difference < BigInt(0)) throw new FoundationError('INSUFFICIENT_AMOUNT', 'Subtraction would produce a negative amount.');
  return money(a.asset, difference.toString());
}
