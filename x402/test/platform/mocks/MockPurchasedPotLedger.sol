// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPurchasedPotLedger} from "../../../src/platform/interfaces/IPurchasedPotLedger.sol";

/// @dev A stand-in for the budget ledger where a suite is about the venue, not the monthly cap: it only records.
contract MockPurchasedPotLedger is IPurchasedPotLedger {
    uint256 public committed;

    function commitPurchasedPot(uint256 amount) external {
        committed += amount;
    }
}
