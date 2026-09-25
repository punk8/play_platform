// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPOTSupply} from "../../../src/platform/interfaces/IPOTSupply.sol";

/// @dev Stands in for the platform token's supply view until POTToken exists. Test-only.
contract MockPOTSupply is IPOTSupply {
    uint256 public completeSupply;

    constructor(uint256 initial) {
        completeSupply = initial;
    }

    function set(uint256 value) external {
        completeSupply = value;
    }
}
