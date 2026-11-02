import { MAX_UINT256 } from "./amounts";

export const WAD = 10n ** 18n;

function assertUnsigned(value: bigint): void {
  if (value < 0n || value > MAX_UINT256)
    throw new RangeError("Value must fit in an unsigned 256-bit integer.");
}

/** Display estimate, rounded down. Output retains the token's decimal scale. */
export function stockEquivalentRaw(
  rawTokenAmount: bigint,
  multiplierWad: bigint,
): bigint {
  assertUnsigned(rawTokenAmount);
  assertUnsigned(multiplierWad);
  return (rawTokenAmount * multiplierWad) / WAD;
}

/** Convert an underlying-stock quote once; preserve the input price's scale. */
export function underlyingToTokenPriceRaw(
  underlyingPriceRaw: bigint,
  multiplierWad: bigint,
): bigint {
  assertUnsigned(underlyingPriceRaw);
  assertUnsigned(multiplierWad);
  return (underlyingPriceRaw * multiplierWad) / WAD;
}

/**
 * Token-denominated feeds already account for the issuer multiplier.
 * This function intentionally has no multiplier parameter. The output keeps
 * the price feed's decimal scale, not token decimals. Display estimates only.
 */
export function valueFromTokenPriceRaw(
  rawTokenAmount: bigint,
  tokenDecimals: number,
  tokenPriceRaw: bigint,
): bigint {
  assertUnsigned(rawTokenAmount);
  assertUnsigned(tokenPriceRaw);
  if (
    !Number.isInteger(tokenDecimals) ||
    tokenDecimals < 0 ||
    tokenDecimals > 255
  )
    throw new RangeError("Invalid token precision.");
  return (rawTokenAmount * tokenPriceRaw) / 10n ** BigInt(tokenDecimals);
}
