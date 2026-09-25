// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ICapitalAllocationController} from "./interfaces/ICapitalAllocationController.sol";

/// @title RewardReserve: the POT inventory behind Proof of Liquidity and the other reward entry points.
/// @notice Tokens arrive by plain transfer (the genesis allocation, buyback restocking). They leave only through
/// `release`, which pays out exactly the amount of a reservation that the capital allocation controller has
/// confirmed, once per reservation, to the address the releasing manager names. No mint, no admin withdrawal:
/// the admin (Timelock) only decides which managers may release.
contract RewardReserve is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant RELEASER_ROLE = keccak256("RELEASER_ROLE");

    error ZeroAddress();
    error ReservationNotConfirmed(uint256 reservationId);
    error AlreadyReleased(uint256 reservationId);

    event Released(uint256 indexed reservationId, address indexed to, uint256 amount, address indexed by);

    IERC20 public immutable POT;
    ICapitalAllocationController public immutable CONTROLLER;

    mapping(uint256 reservationId => bool) public released;
    uint256 public totalReleased;

    constructor(address timelock, IERC20 pot, ICapitalAllocationController controller) {
        if (timelock == address(0) || address(pot) == address(0) || address(controller) == address(0)) {
            revert ZeroAddress();
        }
        POT = pot;
        CONTROLLER = controller;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
    }

    /// @notice Pays out a confirmed reservation, once. The amount is the reservation's, never a parameter.
    function release(uint256 reservationId, address to)
        external
        onlyRole(RELEASER_ROLE)
        nonReentrant
        returns (uint256 amount)
    {
        if (to == address(0)) revert ZeroAddress();
        ICapitalAllocationController.Reservation memory r = CONTROLLER.reservationOf(reservationId);
        if (r.status != ICapitalAllocationController.ReservationStatus.Confirmed) {
            revert ReservationNotConfirmed(reservationId);
        }
        if (released[reservationId]) revert AlreadyReleased(reservationId);
        released[reservationId] = true;
        amount = r.amount;
        totalReleased += amount;
        POT.safeTransfer(to, amount);
        emit Released(reservationId, to, amount, msg.sender);
    }

    function balance() external view returns (uint256) {
        return POT.balanceOf(address(this));
    }
}
