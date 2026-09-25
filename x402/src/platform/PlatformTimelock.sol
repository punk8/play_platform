// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @title PlatformTimelock: the delay every platform parameter change passes through.
/// @notice OpenZeppelin's `TimelockController`, unmodified. The multisig proposes and cancels, anyone may execute
/// an operation whose delay has passed, and after deployment the Timelock administers itself: from then on its
/// own roles can only change through a proposed, delayed operation.
/// @dev Declared here so the artifact is built with the rest of the platform and the deployment plan can name it.
/// No behaviour is added or removed; auditors read OpenZeppelin's contract.
contract PlatformTimelock is TimelockController {
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors, address admin)
        TimelockController(minDelay, proposers, executors, admin)
    {}
}
