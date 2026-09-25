// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of the registry other platform contracts depend on.
interface IProtocolRegistry {
    function collector() external view returns (address);
    function receiverOf(uint256 protocolId) external view returns (address);
}
