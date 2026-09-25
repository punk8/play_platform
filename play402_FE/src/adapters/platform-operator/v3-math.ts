/**
 * V3 position arithmetic for the operator: a tick as a Q64.96 square-root price, and what a position holds at a
 * price. The same method and the same twenty constants as `x402/src/platform/lib/TickPrice.sol`, and held to the
 * same reference vectors (`x402/test/fixtures/tick-price-vectors.json`), so the NAV evidence the operator writes
 * values a position exactly as the contracts would.
 */
// The project targets below ES2020, so bigint literals are written the long way.
const B = (value: string | number) => BigInt(value);
const Q96 = B(2) ** B(96);
const Q128 = B(2) ** B(128);
const MAX_UINT256 = B(2) ** B(256) - B(1);
export const MAX_TICK = 887272;

const FACTORS: readonly bigint[] = [
  '0xfffcb933bd6fad37aa2d162d1a594001', '0xfff97272373d413259a46990580e2139', '0xfff2e50f5f656932ef12357cf3c7fdcb',
  '0xffe5caca7e10e4e61c3624eaa0941ccf', '0xffcb9843d60f6159c9db58835c926643', '0xff973b41fa98c081472e6896dfb254bf',
  '0xff2ea16466c96a3843ec78b326b52860', '0xfe5dee046a99a2a811c461f1969c3052', '0xfcbe86c7900a88aedcffc83b479aa3a3',
  '0xf987a7253ac413176f2b074cf7815e53', '0xf3392b0822b70005940c7a398e4b70f2', '0xe7159475a2c29b7443b29c7fa6e889d8',
  '0xd097f3bdfd2022b8845ad8f792aa5825', '0xa9f746462d870fdf8a65dc1f90e061e4', '0x70d869a156d2a1b890bb3df62baf32f6',
  '0x31be135f97d08fd981231505542fcfa5', '0x9aa508b5b7a84e1c677de54f3e99bc8', '0x5d6af8dedb81196699c329225ee604',
  '0x2216e584f5fa1ea926041bedfe97', '0x48a170391f7dc42444e8fa2',
].map(hex => BigInt(hex));

/** `sqrt(1.0001)^tick` in Q64.96, exactly as the contracts compute it. */
export function sqrtPriceX96AtTick(tick: number): bigint {
  if (!Number.isSafeInteger(tick) || Math.abs(tick) > MAX_TICK) throw new Error(`tick ${tick} is outside the venue's range`);
  const abs = Math.abs(tick);
  let r = abs & 1 ? FACTORS[0] : Q128;
  for (let i = 1; i < 20; i++) if (abs & (1 << i)) r = (r * FACTORS[i]) >> B(128);
  if (tick > 0) r = MAX_UINT256 / r;
  return (r >> B(32)) + (r % (B(1) << B(32)) === B(0) ? B(0) : B(1));
}

/** The two amounts `liquidity` holds between two ticks at `sqrtP`, rounded down. */
export function amountsForLiquidity(sqrtP: bigint, tickLower: number, tickUpper: number, liquidity: bigint): Readonly<{ amount0: bigint; amount1: bigint }> {
  const a = sqrtPriceX96AtTick(tickLower);
  const b = sqrtPriceX96AtTick(tickUpper);
  if (a >= b) throw new Error('the range is empty');
  const amount0 = (lower: bigint, upper: bigint) => ((liquidity * Q96 * (upper - lower)) / upper) / lower;
  const amount1 = (lower: bigint, upper: bigint) => (liquidity * (upper - lower)) / Q96;
  if (sqrtP <= a) return { amount0: amount0(a, b), amount1: B(0) };
  if (sqrtP >= b) return { amount0: B(0), amount1: amount1(a, b) };
  return { amount0: amount0(sqrtP, b), amount1: amount1(a, sqrtP) };
}
