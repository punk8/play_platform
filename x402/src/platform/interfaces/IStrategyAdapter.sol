// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice What a venue must look like to the strategy manager. One adapter, one venue, one instrument.
/// @dev The manager never talks to a venue directly and never trusts one: everything below is *reported* by
/// the adapter and every report is checked before it is used (P3-STRATEGY-CONTRACT section 4).
interface IStrategyAdapter {
    /// @notice Everything the manager needs to decide whether a new position may be opened right now.
    /// @param assetValid the asset contract and its trading status are usable
    /// @param venueValid the pool and the router are usable
    /// @param priceValid the price source answered, and answered with something current
    /// @param halted the instrument is suspended from trading; leaving is still allowed, entering is not
    /// @param oraclePrice the oracle's price of one whole unit of the underlying, at `SCALE`
    /// @param poolPrice the venue's own price of the same, at `SCALE`
    /// @param corporateMultiplier a corporate action's multiplier at `SCALE`; `SCALE` itself means 1×
    /// @param oracleIncludesMultiplier whether `oraclePrice` **already** has the multiplier in it. The manager
    /// applies it exactly when this is false, because V0.4 page 23 says a multiplier already in the oracle
    /// must not be multiplied in a second time
    struct Health {
        bool assetValid;
        bool venueValid;
        bool priceValid;
        bool halted;
        uint256 oraclePrice;
        uint256 poolPrice;
        uint256 corporateMultiplier;
        bool oracleIncludesMultiplier;
    }

    /// @notice The instrument this adapter is exposed to. Two adapters on two pools of the same stock return
    /// the same value, so their exposures add and splitting a position across pools evades nothing.
    function underlying() external view returns (bytes32);

    /// @notice The settlement asset the manager funds it in and gets back.
    function asset() external view returns (IERC20);

    /// @notice What the position is worth right now, in `asset`.
    function positionValue() external view returns (uint256);

    /// @notice Borrowed value, in `asset`. The first phase carries no leverage, so the manager requires zero
    /// before **and** after every call rather than trusting the adapter to stay honest between them.
    function debtValue() external view returns (uint256);

    function health() external view returns (Health memory);

    /// @notice What leaving the whole position would return, and whether a route out exists at all.
    /// @dev `routable == false` is a refusal to open anything new. A position nobody can leave is not a
    /// position, it is a donation.
    function exitQuote() external view returns (bool routable, uint256 proceeds);

    /// @notice Puts `amount` of `asset` to work. The manager has already transferred it.
    function enter(uint256 amount, uint256 minPositionValue) external returns (uint256 spent);

    /// @notice Leaves `shareBps` of the position and returns the proceeds to the manager.
    /// @dev It reports what it did, never what it is worth to the treasury: **the cost basis is the
    /// manager's book**, and the manager computes the disposed share itself. An adapter cannot misreport a
    /// number it is never asked for.
    /// @return proceeds the settlement asset actually transferred to the manager, fees included
    /// @return executionCosts what the venue took out of `proceeds` to get out (swap fees, price impact against
    /// the oracle). `proceeds` is already net of it; the manager adds it back to book the settled figure gross
    /// @return feesCollected fees that reached the treasury by some route **other** than `proceeds`. Zero
    /// for a venue that settles fees in the same transfer; reporting anything else there would book the same
    /// money twice in the manager's identity
    function exit(uint256 shareBps, uint256 minProceeds)
        external
        returns (uint256 proceeds, uint256 executionCosts, uint256 feesCollected);
}
