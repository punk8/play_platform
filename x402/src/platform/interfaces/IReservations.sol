// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice What operating distributions have already promised out of net assets.
/// @dev V0.4 page 23 requires the quota to be recomputed after operating distributions reserve: it is
/// measured against net assets
/// **minus** what has been reserved, recomputed at the moment of each operation rather than cached. Kept as
/// its own interface because the source of that figure is a wiring decision, not a strategy decision.
interface IReservations {
    function reservedValue() external view returns (uint256);
}
