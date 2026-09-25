// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ITreasuryVault} from "./interfaces/ITreasuryVault.sol";

/// @title TreasuryVault: custody of the platform's own capital.
/// @notice Anything can be transferred in; nothing leaves except through `withdraw`, which only the allocator
/// role (the capital allocation controller) may call. The admin (Timelock) manages roles and holds no
/// withdrawal right of its own. User principal never lives here.
contract TreasuryVault is ITreasuryVault, AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ALLOCATOR_ROLE = keccak256("ALLOCATOR_ROLE");

    error ZeroAddress();

    event Withdrawn(IERC20 indexed asset, address indexed to, uint256 amount, address indexed by);

    constructor(address timelock) {
        if (timelock == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
    }

    function withdraw(IERC20 asset, address to, uint256 amount) external onlyRole(ALLOCATOR_ROLE) nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        asset.safeTransfer(to, amount);
        emit Withdrawn(asset, to, amount, msg.sender);
    }

    function balanceOf(IERC20 asset) external view returns (uint256) {
        return asset.balanceOf(address(this));
    }
}
