export const MAX_UINT256 = (1n << 256n) - 1n;

export type AmountErrorCode =
  | "required"
  | "invalid"
  | "precision"
  | "overflow"
  | "zero"
  | "balance-unavailable"
  | "insufficient-balance"
  | "below-minimum"
  | "above-maximum";
export class AmountError extends Error {
  constructor(
    public readonly code: AmountErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AmountError";
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new RangeError(
      "Token decimals must be an integer between 0 and 255.",
    );
}

/** No Number conversion, rounding, exponent notation, or negative amounts. */
export function parseUnits(input: string, decimals: number): bigint {
  assertDecimals(decimals);
  const value = input.trim();
  if (!value) throw new AmountError("required", "Enter an amount.");
  // Bound untrusted input before constructing an arbitrary-size bigint.
  if (value.length > 512)
    throw new AmountError("overflow", "Amount is too large.");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))
    throw new AmountError(
      "invalid",
      "Enter a positive amount using numbers and a decimal point.",
    );
  const [whole = "0", fraction = ""] = value.split(".");
  if (fraction.length > decimals)
    throw new AmountError(
      "precision",
      `Use no more than ${decimals} decimal places.`,
    );
  const amount = BigInt(`${whole || "0"}${fraction.padEnd(decimals, "0")}`);
  if (amount > MAX_UINT256)
    throw new AmountError(
      "overflow",
      "Amount exceeds the supported token limit.",
    );
  return amount;
}

export function formatUnits(amount: bigint, decimals: number): string {
  assertDecimals(decimals);
  if (amount < 0n || amount > MAX_UINT256)
    throw new RangeError("Amount must fit in an unsigned 256-bit integer.");
  if (decimals === 0) return amount.toString();
  const digits = amount.toString().padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return `${digits.slice(0, -decimals)}${fraction ? `.${fraction}` : ""}`;
}

export type AmountValidation =
  | { readonly valid: true; readonly amount: bigint }
  | {
      readonly valid: false;
      readonly code: AmountErrorCode;
      readonly message: string;
    };
export interface AmountConstraints {
  readonly decimals: number;
  /** Omit for an illustrative input; null explicitly means no verified balance. */
  readonly balance?: bigint | null;
  readonly minimum?: bigint;
  readonly maximum?: bigint;
}

export function validateDepositInput(
  input: string,
  constraints: AmountConstraints,
): AmountValidation {
  let amount: bigint;
  try {
    amount = parseUnits(input, constraints.decimals);
  } catch (error) {
    if (error instanceof AmountError)
      return { valid: false, code: error.code, message: error.message };
    throw error;
  }
  if (amount === 0n)
    return {
      valid: false,
      code: "zero",
      message: "Enter an amount greater than zero.",
    };
  if (constraints.balance === null)
    return {
      valid: false,
      code: "balance-unavailable",
      message: "A verified token balance is not available yet.",
    };
  if (constraints.balance !== undefined && amount > constraints.balance)
    return {
      valid: false,
      code: "insufficient-balance",
      message: "Amount exceeds your available balance.",
    };
  if (constraints.minimum !== undefined && amount < constraints.minimum)
    return {
      valid: false,
      code: "below-minimum",
      message: "Amount is below the minimum deposit.",
    };
  if (constraints.maximum !== undefined && amount > constraints.maximum)
    return {
      valid: false,
      code: "above-maximum",
      message: "Amount exceeds the current vault limit.",
    };
  return { valid: true, amount };
}

/** Internal position units use the same exact-unit validation as deposits. */
export const validateWithdrawalInput = validateDepositInput;
