/** String-only number formatting for the public ledger: no floats, truncation instead of rounding. */

const INTEGER = /^-?(0|[1-9][0-9]*)$/;

function integerString(value: string | number | bigint, what: string): string {
  const text = typeof value === 'bigint' ? value.toString() : String(value);
  if (!INTEGER.test(text)) throw new Error(`Not an integer ${what}.`);
  return text;
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `atoms` of an asset with `decimals`, shown with `fraction` decimal places (truncated) and thousands grouping. */
export function formatAtoms(atoms: string | bigint, decimals: number, fraction = 2): string {
  const text = integerString(atoms, 'amount');
  const negative = text.startsWith('-');
  const digits = (negative ? text.slice(1) : text).padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const part = digits.slice(digits.length - decimals).padEnd(fraction, '0').slice(0, fraction);
  const rendered = fraction > 0 ? `${group(whole)}.${part}` : group(whole);
  return negative ? `-${rendered}` : rendered;
}

/** Basis points as a percentage with two places: 2000 -> 20.00%. */
export function formatBps(bps: string | number | bigint): string {
  const text = integerString(bps, 'basis-point value');
  const value = BigInt(text);
  const whole = value / BigInt(100);
  const part = (value % BigInt(100)).toString().padStart(2, '0');
  return `${whole.toString()}.${part}%`;
}

/** floor(10000 * numerator / denominator) as a string, or null when the denominator is zero. */
export function ratioBps(numerator: string | bigint, denominator: string | bigint): string | null {
  const num = BigInt(integerString(numerator, 'numerator'));
  const den = BigInt(integerString(denominator, 'denominator'));
  if (den === BigInt(0)) return null;
  return ((num * BigInt(10000)) / den).toString();
}

/** Unix seconds -> `YYYY-MM-DD HH:MM UTC`, independent of the machine locale. */
export function formatUtc(seconds: string | number | bigint): string {
  const value = Number(integerString(seconds, 'timestamp'));
  const date = new Date(value * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** A chain failure in one readable line: viem's short message, never the URL, request body and version its full message carries. */
export function chainErrorLine(error: unknown): string {
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage;
  return typeof short === 'string' && short.trim() ? short.trim() : 'The node did not answer.';
}
