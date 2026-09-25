// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title HousePOTVault: custody of the principal locked by Seats.
/// @notice Holds the `$POT` of every open position. The seat ledger is the only caller: it credits principal that
/// has arrived and pays it back when a withdrawal has matured.
/// @dev There is no sweep, no rescue and no emergency withdrawal — not for an admin, not for the Timelock. The
/// cover invariant `balance >= principalOutstanding` is the point of the contract, and a token sent here by
/// mistake stays here; that is the price of the guarantee (P3-HOUSE-SEAT-CONTRACT section 6).
contract HousePOTVault {
    using SafeERC20 for IERC20;

    error NotController();
    error ZeroAddress();
    error NotFunded(uint256 required, uint256 available);

    event PrincipalCredited(uint256 amount, uint256 outstanding);
    event PrincipalPaid(address indexed to, uint256 amount, uint256 outstanding);

    IERC20 public immutable TOKEN;
    address public immutable CONTROLLER;

    /// @notice What the vault owes to open positions. Never above its balance.
    uint256 public principalOutstanding;

    constructor(IERC20 token, address controller) {
        if (address(token) == address(0) || controller == address(0)) revert ZeroAddress();
        TOKEN = token;
        CONTROLLER = controller;
    }

    modifier onlyController() {
        if (msg.sender != CONTROLLER) revert NotController();
        _;
    }

    /// @notice Records principal whose tokens have already arrived. The balance is checked, not assumed, so the
    /// cover invariant holds however the tokens got here.
    function creditPrincipal(uint256 amount) external onlyController {
        uint256 required = principalOutstanding + amount;
        uint256 available = TOKEN.balanceOf(address(this));
        if (available < required) revert NotFunded(required, available);
        principalOutstanding = required;
        emit PrincipalCredited(amount, required);
    }

    /// @notice Returns matured principal. Only the seat ledger decides that it has matured, and only it names
    /// the House owner as the recipient.
    function payPrincipal(address to, uint256 amount) external onlyController {
        principalOutstanding -= amount;
        TOKEN.safeTransfer(to, amount);
        emit PrincipalPaid(to, amount, principalOutstanding);
    }
}
