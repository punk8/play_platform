// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The one thing the buyback executor needs of the budget ledger: to count `$POT` it bought for partners
/// against the month's reward commitment cap (V0.4 p20), refusing the whole purchase if the month is full.
interface IPurchasedPotLedger {
    function commitPurchasedPot(uint256 amount) external;
}
