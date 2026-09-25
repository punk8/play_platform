// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Fixed epoch calendar of the Playpot platform: epoch ids start at 1 at T0 and are 0 before it.
interface IEpochManager {
    function T0() external view returns (uint256);
    function EPOCH_LENGTH() external view returns (uint256);
    function SEASON_EPOCHS() external view returns (uint256);
    function epochAt(uint256 timestamp) external view returns (uint64);
    function currentEpoch() external view returns (uint64);
    function epochStart(uint64 epochId) external view returns (uint256);
    function epochEnd(uint64 epochId) external view returns (uint256);
    function seasonOf(uint64 epochId) external view returns (uint64);
}
