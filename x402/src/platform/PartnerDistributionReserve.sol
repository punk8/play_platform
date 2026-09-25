// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title PartnerDistributionReserve: the operating assets set aside for partner distributions.
/// @notice Holds any number of assets. The distribution manager is the only caller: it pays a root's leaf totals
/// into the distributor, and a voided root's assets come back here.
/// @dev No sweep, no rescue and no emergency withdrawal — not for an operator, not for the Timelock. The only
/// way out is a funding the manager decided, and the manager can only decide one against a proposed root
/// (P3-PARTNER-DISTRIBUTION-CONTRACT section 2).
contract PartnerDistributionReserve {
    using SafeERC20 for IERC20;

    error NotManager();
    error ZeroAddress();

    event Released(address indexed asset, address indexed to, uint256 amount);

    /// @notice The only address that may move anything out of here; set at construction and immutable.
    address public immutable MANAGER;

    constructor(address manager) {
        if (manager == address(0)) revert ZeroAddress();
        MANAGER = manager;
    }

    function release(IERC20 asset, address to, uint256 amount) external {
        if (msg.sender != MANAGER) revert NotManager();
        asset.safeTransfer(to, amount);
        emit Released(address(asset), to, amount);
    }

    function heldOf(IERC20 asset) external view returns (uint256) {
        return asset.balanceOf(address(this));
    }
}
