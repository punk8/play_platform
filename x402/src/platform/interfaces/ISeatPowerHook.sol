// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Told how many seats a position was earning with, immediately before that number changes.
/// @dev The seat-time accounting itself is K2-5 (`SeatPowerController`); the seat ledger only guarantees the
/// call happens before the change, so no interval is ever counted with the wrong number of seats.
interface ISeatPowerHook {
    function checkpoint(uint256 positionId, uint256 eligibleSeatsBefore) external;
}
