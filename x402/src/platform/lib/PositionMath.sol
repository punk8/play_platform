// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title PositionMath: what a V3 position holds, and what a trade against constant liquidity returns.
/// @notice The concentrated-liquidity identities, written from their definitions for this project under its MIT
/// licence: a position of liquidity `L` between square-root prices `a < b` holds, at square-root price `p`,
///     token0 = L * (1/max(p,a) - 1/b)   and   token1 = L * (min(p,b) - a)
/// all in Q64.96, and a swap that stays inside one liquidity range moves `sqrt(P)` along those same curves. Every
/// function rounds down: these figures value a position or estimate an exit, and an estimate that errs is safer
/// small than large.
library PositionMath {
    uint256 internal constant Q96 = 1 << 96;

    error InvalidRange();

    /// @notice The two amounts `liquidity` holds between `sqrtA` and `sqrtB` at `sqrtP`.
    function amountsForLiquidity(uint160 sqrtP, uint160 sqrtA, uint160 sqrtB, uint128 liquidity)
        internal
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        if (sqrtA >= sqrtB || sqrtA == 0) revert InvalidRange();
        if (sqrtP <= sqrtA) return (_amount0(sqrtA, sqrtB, liquidity), 0);
        if (sqrtP >= sqrtB) return (0, _amount1(sqrtA, sqrtB, liquidity));
        return (_amount0(sqrtP, sqrtB, liquidity), _amount1(sqrtA, sqrtP, liquidity));
    }

    /// @notice The square-root price, Q64.96, of `price` token1 atoms per 1e18 token0 atoms.
    function sqrtPriceFromPrice(uint256 price1PerToken0E18) internal pure returns (uint160) {
        return uint160(Math.sqrt(Math.mulDiv(price1PerToken0E18, 1 << 192, 1e18)));
    }

    /// @notice What selling `amountIn` of token0 into liquidity `liquidity` at `sqrtP` returns in token1, after a fee
    /// of `feePips` millionths, if the trade stays inside the current range.
    function sellToken0(uint160 sqrtP, uint128 liquidity, uint256 amountIn, uint24 feePips)
        internal
        pure
        returns (uint256 out)
    {
        if (liquidity == 0 || amountIn == 0) return 0;
        uint256 net = Math.mulDiv(amountIn, 1e6 - feePips, 1e6);
        // Adding token0 lowers sqrt(P): p' = L*p / (L + x*p/Q96).
        uint256 lq = uint256(liquidity) << 96;
        uint256 next = Math.mulDiv(lq, sqrtP, lq + net * sqrtP);
        out = Math.mulDiv(liquidity, sqrtP - next, Q96);
    }

    /// @notice What selling `amountIn` of token1 into liquidity `liquidity` at `sqrtP` returns in token0, after a fee
    /// of `feePips` millionths, if the trade stays inside the current range.
    function sellToken1(uint160 sqrtP, uint128 liquidity, uint256 amountIn, uint24 feePips)
        internal
        pure
        returns (uint256 out)
    {
        if (liquidity == 0 || amountIn == 0) return 0;
        uint256 net = Math.mulDiv(amountIn, 1e6 - feePips, 1e6);
        // Adding token1 raises sqrt(P): p' = p + y*Q96/L.
        uint256 next = uint256(sqrtP) + Math.mulDiv(net, Q96, liquidity);
        out = _amount0(sqrtP, uint160(next), liquidity);
    }

    function _amount0(uint160 lower, uint160 upper, uint128 liquidity) private pure returns (uint256) {
        return Math.mulDiv(uint256(liquidity) << 96, upper - lower, upper) / lower;
    }

    function _amount1(uint160 lower, uint160 upper, uint128 liquidity) private pure returns (uint256) {
        return Math.mulDiv(liquidity, upper - lower, Q96);
    }
}
