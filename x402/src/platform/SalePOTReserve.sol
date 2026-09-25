// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title SalePOTReserve: the `$POT` a settled sale owes to buyers who have not claimed it yet.
/// @notice Holds the sale principal line of the genesis table. The seat ledger commits what a settlement owes,
/// pays it into a House's vault when the buyer claims, and may release only the part nobody is owed.
/// @dev No sweep and no rescue: `releaseUnclaimed` can never touch the committed total, so
/// `balance >= unclaimedSalePOT` holds at every moment (P3-HOUSE-SEAT-CONTRACT section 6).
contract SalePOTReserve {
    using SafeERC20 for IERC20;

    error NotController();
    error ZeroAddress();
    error NotFunded(uint256 required, uint256 available);
    error NotSpare(uint256 requested, uint256 spare);

    event Committed(uint256 amount, uint256 unclaimed);
    event Claimed(address indexed to, uint256 amount, uint256 unclaimed);
    event UnclaimedReleased(address indexed to, uint256 amount);

    IERC20 public immutable TOKEN;
    address public immutable CONTROLLER;

    /// @notice What a settled sale owes and nobody has claimed. Never above the balance.
    uint256 public unclaimedSalePOT;

    constructor(IERC20 token, address controller) {
        if (address(token) == address(0) || controller == address(0)) revert ZeroAddress();
        TOKEN = token;
        CONTROLLER = controller;
    }

    modifier onlyController() {
        if (msg.sender != CONTROLLER) revert NotController();
        _;
    }

    /// @notice Records what a settlement owes. The tokens must already be here.
    function commit(uint256 amount) external onlyController {
        uint256 required = unclaimedSalePOT + amount;
        uint256 available = TOKEN.balanceOf(address(this));
        if (available < required) revert NotFunded(required, available);
        unclaimedSalePOT = required;
        emit Committed(amount, required);
    }

    /// @notice Pays a claim into a House's vault.
    function payClaim(address to, uint256 amount) external onlyController {
        unclaimedSalePOT -= amount;
        TOKEN.safeTransfer(to, amount);
        emit Claimed(to, amount, unclaimedSalePOT);
    }

    /// @notice Returns `$POT` that no buyer is owed — the unsold remainder of a closed sale. It can never reach
    /// the committed total, whatever the caller asks for.
    function releaseUnclaimed(address to, uint256 amount) external onlyController {
        uint256 spare = TOKEN.balanceOf(address(this)) - unclaimedSalePOT;
        if (amount > spare) revert NotSpare(amount, spare);
        TOKEN.safeTransfer(to, amount);
        emit UnclaimedReleased(to, amount);
    }
}
