// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Complete supply of the platform token: minted supply plus commitments not yet minted (V0.4 p19).
interface IPOTSupply {
    function completeSupply() external view returns (uint256);
}
