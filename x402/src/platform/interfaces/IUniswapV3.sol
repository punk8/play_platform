// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The slices of a Uniswap V3 deployment the platform reads or calls: a pool, its factory and the swap
/// router. Declared here rather than imported, as `IPositionManager` is, so the platform does not depend on the
/// venue's source tree; every address is frozen at construction and checked on the target chain before use.
/// Robinhood Chain mainnet (4663) addresses are in PLATFORM-CHAIN-CHECKLIST.md section 3.
interface IUniswapV3PoolLike {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);

    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    /// @notice The tick and seconds-per-liquidity accumulators `secondsAgos[i]` seconds ago. Reverts when a moment
    /// is older than the oldest observation the pool keeps.
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);

    /// @notice One slot of the pool's observation ring: when it was written and the accumulators then. A slot the
    /// ring has grown into but not yet written reads `initialized == false`.
    function observations(uint256 index)
        external
        view
        returns (
            uint32 blockTimestamp,
            int56 tickCumulative,
            uint160 secondsPerLiquidityCumulativeX128,
            bool initialized
        );

    /// @notice Lengthens the pool's observation buffer. Anyone may pay for it.
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

interface IUniswapV3FactoryLike {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
    /// @notice Zero for a fee tier the factory has not enabled.
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

/// @notice SwapRouter02's exact-input call. Unlike the first router it takes no deadline; a buyback is one call,
/// so the block it lands in is the only moment its minimum has to hold.
interface ISwapRouter02Like {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}
