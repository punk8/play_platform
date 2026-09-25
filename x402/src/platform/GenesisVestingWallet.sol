// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";

/// @title GenesisVestingWallet: an OpenZeppelin VestingWallet (REF-08) that names the genesis line it holds.
/// @notice Linear vesting from `startTimestamp` over `durationSeconds`; a cliff is expressed as
/// `start = TGE + cliff`, so nothing is releasable before it. The beneficiary (owner) is the multisig named by
/// decision D-K2c; `release(token)` may be called by anyone and always pays the beneficiary. Unvested tokens
/// never vote and never count as external net assets.
contract GenesisVestingWallet is VestingWallet {
    bytes32 public immutable LINE;

    constructor(bytes32 line, address beneficiary, uint64 startTimestamp, uint64 durationSeconds)
        VestingWallet(beneficiary, startTimestamp, durationSeconds)
    {
        LINE = line;
    }
}
