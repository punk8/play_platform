import { describe, expect, it } from "vitest";
import {
  AmountError,
  MAX_UINT256,
  formatUnits,
  parseUnits,
  validateDepositInput,
} from "./amounts";

describe("exact token units", () => {
  it("retains wei beyond floating-point precision and round trips", () => {
    const text = "123456789012345678.123456789012345678";
    expect(parseUnits(text, 18)).toBe(123456789012345678123456789012345678n);
    expect(formatUnits(parseUnits(text, 18), 18)).toBe(text);
  });

  it("handles fractions, leading zeros, and tokens without fractional units", () => {
    expect(parseUnits(".25", 6)).toBe(250000n);
    expect(parseUnits(" 0001.2300 ", 6)).toBe(1230000n);
    expect(parseUnits("12", 0)).toBe(12n);
    expect(formatUnits(1230000n, 6)).toBe("1.23");
    expect(formatUnits(0n, 18)).toBe("0");
  });

  it.each([
    "-1",
    "+1",
    "1e6",
    "1,000",
    "1_000",
    "NaN",
    "Infinity",
    "0x10",
    ".",
    "1.2.3",
  ])("rejects ambiguous input %s", (value) => {
    expect(() => parseUnits(value, 18)).toThrow(AmountError);
  });

  it("rejects excess precision without silently rounding", () => {
    expect(validateDepositInput("1.0000001", { decimals: 6 })).toMatchObject({
      valid: false,
      code: "precision",
    });
    expect(() => parseUnits("1.0", 0)).toThrow(AmountError);
  });

  it("enforces uint256 and bounds long untrusted input", () => {
    expect(parseUnits(MAX_UINT256.toString(), 0)).toBe(MAX_UINT256);
    expect(() => parseUnits((MAX_UINT256 + 1n).toString(), 0)).toThrow(
      AmountError,
    );
    expect(() => parseUnits("9".repeat(513), 18)).toThrow(AmountError);
    expect(() => formatUnits(-1n, 18)).toThrow(RangeError);
    expect(() => parseUnits("1", 256)).toThrow(RangeError);
  });

  it("keeps unavailable balances distinct from zero and rejects excess spending", () => {
    expect(validateDepositInput("", { decimals: 6 })).toMatchObject({
      valid: false,
      code: "required",
    });
    expect(validateDepositInput("0", { decimals: 6 })).toMatchObject({
      valid: false,
      code: "zero",
    });
    expect(
      validateDepositInput("1", { decimals: 6, balance: null }),
    ).toMatchObject({ valid: false, code: "balance-unavailable" });
    expect(
      validateDepositInput("1", { decimals: 6, balance: 0n }),
    ).toMatchObject({ valid: false, code: "insufficient-balance" });
    expect(
      validateDepositInput("1.000001", { decimals: 6, balance: 1000000n }),
    ).toMatchObject({ valid: false, code: "insufficient-balance" });
    expect(
      validateDepositInput("1", { decimals: 6, balance: 1000000n }),
    ).toEqual({ valid: true, amount: 1000000n });
  });

  it("enforces vault limits using exact raw units", () => {
    expect(
      validateDepositInput("0.99", { decimals: 2, minimum: 100n }),
    ).toMatchObject({ valid: false, code: "below-minimum" });
    expect(
      validateDepositInput("1.01", { decimals: 2, maximum: 100n }),
    ).toMatchObject({ valid: false, code: "above-maximum" });
  });
});
