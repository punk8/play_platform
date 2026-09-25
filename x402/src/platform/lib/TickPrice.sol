// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title TickPrice: a V3 tick read as a price.
/// @notice A V3 pool prices token0 in token1 at `1.0001^tick` and keeps the square root of that in Q64.96. This
/// library computes `sqrt(1.0001)^tick` by binary exponentiation over the bits of `|tick|`, multiplying by the twenty
/// factors `floor(2^128 / sqrt(1.0001)^(2^i))`. Those factors were computed for this file from their definition, with
/// 200-digit decimal arithmetic (`test/fixtures/tick-price-vectors.py --constants` prints them again), and the result
/// is held by a differential test to values computed from the definition too.
/// @dev Written for this project under its MIT licence. It deliberately does not copy the venue's own tick library,
/// which is GPL: the method is the textbook one and the constants are facts of arithmetic, so nothing here needs it.
library TickPrice {
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = 887272;

    error TickOutOfRange(int24 tick);
    error EmptyWindow();

    /// @notice `sqrt(1.0001)^tick` in Q64.96. Within one unit plus one part in 1e19 of the exact value over the whole
    /// tick range (the differential test's bound); the last step rounds up.
    function sqrtPriceX96(int24 tick) internal pure returns (uint160) {
        uint256 abs = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
        if (abs > uint256(int256(MAX_TICK))) revert TickOutOfRange(tick);

        // `sqrt(1.0001)^-abs` in Q128: one factor per set bit. Each product is below 2^256 because both sides are at
        // most 2^128, and each shift keeps the running value at most 2^128.
        uint256 r = abs & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 1 << 128;
        if (abs & 0x2 != 0) r = (r * 0xfff97272373d413259a46990580e2139) >> 128;
        if (abs & 0x4 != 0) r = (r * 0xfff2e50f5f656932ef12357cf3c7fdcb) >> 128;
        if (abs & 0x8 != 0) r = (r * 0xffe5caca7e10e4e61c3624eaa0941ccf) >> 128;
        if (abs & 0x10 != 0) r = (r * 0xffcb9843d60f6159c9db58835c926643) >> 128;
        if (abs & 0x20 != 0) r = (r * 0xff973b41fa98c081472e6896dfb254bf) >> 128;
        if (abs & 0x40 != 0) r = (r * 0xff2ea16466c96a3843ec78b326b52860) >> 128;
        if (abs & 0x80 != 0) r = (r * 0xfe5dee046a99a2a811c461f1969c3052) >> 128;
        if (abs & 0x100 != 0) r = (r * 0xfcbe86c7900a88aedcffc83b479aa3a3) >> 128;
        if (abs & 0x200 != 0) r = (r * 0xf987a7253ac413176f2b074cf7815e53) >> 128;
        if (abs & 0x400 != 0) r = (r * 0xf3392b0822b70005940c7a398e4b70f2) >> 128;
        if (abs & 0x800 != 0) r = (r * 0xe7159475a2c29b7443b29c7fa6e889d8) >> 128;
        if (abs & 0x1000 != 0) r = (r * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
        if (abs & 0x2000 != 0) r = (r * 0xa9f746462d870fdf8a65dc1f90e061e4) >> 128;
        if (abs & 0x4000 != 0) r = (r * 0x70d869a156d2a1b890bb3df62baf32f6) >> 128;
        if (abs & 0x8000 != 0) r = (r * 0x31be135f97d08fd981231505542fcfa5) >> 128;
        if (abs & 0x10000 != 0) r = (r * 0x9aa508b5b7a84e1c677de54f3e99bc8) >> 128;
        if (abs & 0x20000 != 0) r = (r * 0x5d6af8dedb81196699c329225ee604) >> 128;
        if (abs & 0x40000 != 0) r = (r * 0x2216e584f5fa1ea926041bedfe97) >> 128;
        if (abs & 0x80000 != 0) r = (r * 0x48a170391f7dc42444e8fa2) >> 128;

        // A positive tick is the reciprocal: `2^256 / r` is `sqrt(1.0001)^abs` in Q128.
        if (tick > 0) r = type(uint256).max / r;
        return uint160((r >> 32) + (r % (1 << 32) == 0 ? 0 : 1));
    }

    /// @notice What `baseAmount` of `base` is worth in `quote` at `tick`, rounded down. `base` and `quote` are the
    /// pool's two tokens; the lower address is token0, as the venue orders them.
    function quoteAtTick(int24 tick, uint256 baseAmount, address base, address quote) internal pure returns (uint256) {
        uint256 sqrtP = sqrtPriceX96(tick);
        // The square of a Q64.96 fits in 256 bits only below 2^128; above it, square at Q128 instead.
        if (sqrtP <= type(uint128).max) {
            uint256 ratioX192 = sqrtP * sqrtP;
            return
                base < quote
                    ? Math.mulDiv(ratioX192, baseAmount, 1 << 192)
                    : Math.mulDiv(1 << 192, baseAmount, ratioX192);
        }
        uint256 ratioX128 = Math.mulDiv(sqrtP, sqrtP, 1 << 64);
        return
            base < quote ? Math.mulDiv(ratioX128, baseAmount, 1 << 128) : Math.mulDiv(1 << 128, baseAmount, ratioX128);
    }

    /// @notice The arithmetic mean tick of a window from two tick accumulators, rounded toward negative infinity.
    function meanTick(int56 cumulativeDelta, uint32 window) internal pure returns (int24) {
        if (window == 0) revert EmptyWindow();
        int56 w = int56(uint56(window));
        int56 t = cumulativeDelta / w;
        if (cumulativeDelta < 0 && cumulativeDelta % w != 0) t--;
        return int24(t);
    }

    /// @notice The harmonic mean of the pool's in-range liquidity over a window, from two seconds-per-liquidity
    /// accumulators (Q128). The venue counts a second with nothing in range as a second at liquidity 1, so an empty
    /// pool reads as a mean near 1 and fails any floor it is compared against, rather than reading as deep.
    function harmonicMeanLiquidity(uint160 secondsPerLiquidityDeltaX128, uint32 window)
        internal
        pure
        returns (uint128)
    {
        if (window == 0) revert EmptyWindow();
        // Unreachable over a nonzero window, since the accumulator grows by at least one per second.
        if (secondsPerLiquidityDeltaX128 == 0) return type(uint128).max;
        uint256 l = (uint256(window) << 128) / secondsPerLiquidityDeltaX128;
        return l > type(uint128).max ? type(uint128).max : uint128(l);
    }
}
