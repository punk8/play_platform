import { describe, expect, it } from "vitest";
import {
  WAD,
  stockEquivalentRaw,
  underlyingToTokenPriceRaw,
  valueFromTokenPriceRaw,
} from "./valuation";

describe("raw tokens and stock-equivalent display units", () => {
  it("applies the multiplier to underlying quotes, but not a second time to token feeds", () => {
    const tokens = 2n * WAD;
    const multiplier = (105n * WAD) / 100n;
    const underlyingPrice = 100n * 10n ** 8n;
    const tokenFeedPrice = 105n * 10n ** 8n;
    expect(stockEquivalentRaw(tokens, multiplier)).toBe((21n * WAD) / 10n);
    expect(underlyingToTokenPriceRaw(underlyingPrice, multiplier)).toBe(
      tokenFeedPrice,
    );
    expect(valueFromTokenPriceRaw(tokens, 18, tokenFeedPrice)).toBe(
      210n * 10n ** 8n,
    );
    expect(tokens).toBe(2n * WAD);
  });

  it("rounds display estimates down and rejects invalid units", () => {
    expect(stockEquivalentRaw(1n, WAD / 2n)).toBe(0n);
    expect(valueFromTokenPriceRaw(1n, 6, 123456789n)).toBe(123n);
    expect(() => valueFromTokenPriceRaw(1n, -1, 1n)).toThrow(RangeError);
    expect(() => underlyingToTokenPriceRaw(-1n, WAD)).toThrow(RangeError);
  });
});
