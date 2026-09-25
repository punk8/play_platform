// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The market a buyback is executed on.
/// @dev There is no `$POT` market on Robinhood testnet, so this is the shape an eligible venue would have to
/// present. Everything below is *reported* by the venue and every report is checked before it is used.
interface IBuybackVenue {
    /// @param referencePrice settlement asset per whole `$POT`, at 1e18. Used **only** to bound slippage; it
    /// never authorises a trade, because V0.4 page 25 forbids supporting a fixed price
    /// @param depth effective depth, in the settlement asset
    /// @param periodVolume the venue's volume in the period the executor is buying in, in the settlement asset
    /// @param updatedAt when the observation was taken
    /// @param protocolOwned whether this is the protocol's own pool, in which case a fee that comes back is
    /// money the protocol already had and must be removed from revenue rather than counted again
    struct Observation {
        uint256 referencePrice;
        uint256 depth;
        uint256 periodVolume;
        uint64 updatedAt;
        bool protocolOwned;
    }

    /// @notice The market as it stands, for a buy in `periodId`. The period is named because the executor's
    /// participation cap counts its own spending per period, and the volume it is compared with must be the same
    /// period's rather than whatever window the venue happens to keep.
    function observe(uint64 periodId) external view returns (Observation memory);

    /// @notice Spends at most `maxSpend` of the settlement asset on `$POT`, refusing below `minPotOut`.
    /// @return potOut the `$POT` delivered to the caller
    /// @return spent the settlement asset actually taken
    /// @return internalFeeRebate the part of the fee that returned to the protocol because this is its own
    /// pool. Zero for any venue the protocol does not own
    function buy(uint256 maxSpend, uint256 minPotOut)
        external
        returns (uint256 potOut, uint256 spent, uint256 internalFeeRebate);
}
