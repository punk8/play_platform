// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IPositionManager} from "./interfaces/IPositionManager.sol";

/// @title MarketLiquidityVault: custody of the protocol's own liquidity.
/// @notice Holds the two pool assets and every position of the protocol. Only the manager may instruct it, and
/// only in three ways: hand it a pool asset for one operation, hand a position to a migration target, and accept
/// a position from the frozen position manager. A pool asset can go nowhere but to the manager, which returns
/// what the venue did not take in the same transaction.
/// @dev There is no sweep, no rescue and no general approve — not for an operator, not for the Timelock. The
/// manager is named once, before anything is in the vault, and can never be changed: replacing it means
/// migrating the position to a new vault, which the Timelock does in the open (P3-POL-CONTRACT section 2).
contract MarketLiquidityVault is IERC721Receiver {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error NotManager();
    error NotDeployer();
    error ManagerAlreadySet();
    error NotAPoolAsset(address token);
    error NotThePositionManager(address sender);
    error PairOutOfOrder(address token0, address token1);

    event ManagerSet(address indexed manager);
    event SentToManager(address indexed token, uint256 amount);
    event PositionReceived(uint256 indexed tokenId, address indexed from);
    event PositionTransferred(uint256 indexed tokenId, address indexed to);

    IPositionManager public immutable POSITION_MANAGER;
    IERC20 public immutable TOKEN0;
    IERC20 public immutable TOKEN1;

    /// @notice The only address that may instruct this vault; set once, before anything is held here.
    address public manager;

    /// @notice The account that deployed this vault, and the only one that may name its manager. Without it
    /// `setManager` was open to anyone once, and naming a manager also approves it for every position the vault
    /// will ever hold at the venue.
    address public immutable DEPLOYER;

    constructor(IPositionManager positionManager, IERC20 token0, IERC20 token1) {
        if (address(positionManager) == address(0) || address(token0) == address(0) || address(token1) == address(0)) {
            revert ZeroAddress();
        }
        // The venue orders the pair by address; a vault built the other way round could never open a position.
        if (address(token0) >= address(token1)) revert PairOutOfOrder(address(token0), address(token1));
        POSITION_MANAGER = positionManager;
        TOKEN0 = token0;
        TOKEN1 = token1;
        DEPLOYER = msg.sender;
    }

    modifier onlyManager() {
        if (msg.sender != manager) revert NotManager();
        _;
    }

    /// @notice Names the manager and lets it operate this vault's positions at the venue. Once only.
    function setManager(address manager_) external {
        if (msg.sender != DEPLOYER) revert NotDeployer();
        if (manager != address(0)) revert ManagerAlreadySet();
        if (manager_ == address(0)) revert ZeroAddress();
        manager = manager_;
        POSITION_MANAGER.setApprovalForAll(manager_, true);
        emit ManagerSet(manager_);
    }

    /// @notice Hands a pool asset to the manager for one operation. The venue pulls from whoever calls it, so
    /// the manager must hold the tokens while it works; it returns whatever the venue did not take in the same
    /// transaction. The destination is **not** a parameter: it is always the manager, and no other token moves.
    function sendToManager(IERC20 token, uint256 amount) external onlyManager {
        if (token != TOKEN0 && token != TOKEN1) revert NotAPoolAsset(address(token));
        token.safeTransfer(manager, amount);
        emit SentToManager(address(token), amount);
    }

    /// @notice Hands a position to another vault when the venue changes. Only the manager, which only does it
    /// under the Timelock.
    function transferPosition(address to, uint256 tokenId) external onlyManager {
        if (to == address(0)) revert ZeroAddress();
        POSITION_MANAGER.safeTransferFrom(address(this), to, tokenId);
        emit PositionTransferred(tokenId, to);
    }

    /// @dev Accepts positions from the frozen position manager and from nowhere else.
    function onERC721Received(address, address from, uint256 tokenId, bytes calldata) external returns (bytes4) {
        if (msg.sender != address(POSITION_MANAGER)) revert NotThePositionManager(msg.sender);
        emit PositionReceived(tokenId, from);
        return IERC721Receiver.onERC721Received.selector;
    }
}
