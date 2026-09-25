// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Arbitrum's ArbSys precompile at 0x64, as far as `L2Block` reads it: the chain's own block number, which an
/// Arbitrum chain does not report as `block.number`.
contract MockArbSys {
    uint256 internal _number;

    function set(uint256 number_) external {
        _number = number_;
    }

    function arbBlockNumber() external view returns (uint256) {
        return _number;
    }
}
