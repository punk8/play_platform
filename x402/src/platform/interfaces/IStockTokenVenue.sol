// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The venue a `StockTokenLPAdapter` trades on: a Stock Token / settlement-asset pool.
/// @dev No such venue exists on Robinhood testnet — no DEX, no Stock Tokens, no USDG, no price oracle (K0-4).
/// This interface is the shape an eligible venue would have to present, written so the adapter can be built
/// and tested now and wired to a real venue only after it has been verified item by item, which V0.4 page 23
/// requires of each specific asset, chain and venue.
interface IStockTokenVenue {
    function addLiquidity(uint256 amountAsset, uint256 minPositionValue) external returns (uint256 liquidity);
    /// @return proceeds the settlement asset transferred to the caller, net of the costs of getting out
    /// @return executionCosts what getting out cost, already taken out of `proceeds`
    function removeLiquidity(uint256 liquidity, uint256 minProceeds)
        external
        returns (uint256 proceeds, uint256 executionCosts);
    /// @notice Sweeps accrued trading fees to the caller.
    function collectFees() external returns (uint256 fees);
    function valueOf(uint256 liquidity) external view returns (uint256);
    /// @notice What removing `liquidity` would return, and whether a route out exists at all.
    function quoteRemove(uint256 liquidity) external view returns (bool routable, uint256 proceeds);
}

/// @notice The price and status data V0.4 page 23 requires to be valid before any new position is opened:
/// the asset contract, the pool and router, the trading status, and the corporate-action data.
interface IStockTokenOracle {
    function assetValid() external view returns (bool);
    function venueValid() external view returns (bool);
    /// @return value the price of one whole unit of the underlying, at 1e18
    /// @return valid whether the source answered with something current
    function price() external view returns (uint256 value, bool valid);
    function poolPrice() external view returns (uint256);
    /// @notice Suspended from trading. Leaving a position stays allowed; opening one does not.
    function halted() external view returns (bool);
    /// @return multiplier the corporate action's multiplier at 1e18; 1e18 means 1x
    /// @return includedInPrice whether `price()` already has it in. The manager applies it exactly when this
    /// is false, because a multiplier the oracle already contains must not be multiplied in again
    function corporateMultiplier() external view returns (uint256 multiplier, bool includedInPrice);
}
