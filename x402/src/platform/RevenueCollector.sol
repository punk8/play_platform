// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEpochManager} from "./interfaces/IEpochManager.sol";
import {IProtocolRegistry} from "./interfaces/IProtocolRegistry.sol";
import {IRevenueReceiver} from "./interfaces/IRevenueReceiver.sol";

/// @title RevenueCollector: turns receiver balances into attributed, epoch-stamped contributions.
/// @notice Only assets on the qualified list count. `sweep` moves the whole receiver balance into the
/// treasury vault, checks that the vault received exactly that amount and records it against the protocol and
/// the current platform epoch. Anyone may sweep; a sweep with nothing to move is a no-op without an event.
/// Tokens sent straight to the vault never enter this ledger.
contract RevenueCollector is AccessControl, ReentrancyGuard {
    error ZeroAddress();
    error AssetNotQualified(IERC20 asset);
    error UnknownProtocol(uint256 protocolId);
    error UnsupportedAsset(IERC20 asset);
    error AssetQualifiedUseSweep();

    event RevenueContributed(uint256 indexed protocolId, IERC20 indexed asset, uint256 amount, uint64 indexed epochId);
    event AssetQualified(IERC20 indexed asset, bool qualified);
    event Rescued(uint256 indexed protocolId, IERC20 indexed asset, address indexed to, uint256 amount);

    IProtocolRegistry public immutable REGISTRY;
    IEpochManager public immutable EPOCHS;
    address public immutable VAULT;

    mapping(IERC20 asset => bool) public qualified;
    mapping(uint256 protocolId => mapping(IERC20 asset => mapping(uint64 epochId => uint256))) public contributed;
    mapping(uint256 protocolId => mapping(IERC20 asset => uint256)) public totalContributed;

    constructor(address timelock, IProtocolRegistry registry, IEpochManager epochs, address vault) {
        if (
            timelock == address(0) || address(registry) == address(0) || address(epochs) == address(0)
                || vault == address(0)
        ) revert ZeroAddress();
        REGISTRY = registry;
        EPOCHS = epochs;
        VAULT = vault;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
    }

    function setQualified(IERC20 asset, bool isQualified) external onlyRole(DEFAULT_ADMIN_ROLE) {
        qualified[asset] = isQualified;
        emit AssetQualified(asset, isQualified);
    }

    /// @notice Moves the receiver balance of `protocolId` in `asset` to the vault and records the contribution.
    function sweep(uint256 protocolId, IERC20 asset) external nonReentrant returns (uint256 amount, uint64 epochId) {
        if (!qualified[asset]) revert AssetNotQualified(asset);
        address receiver = REGISTRY.receiverOf(protocolId);
        if (receiver == address(0)) revert UnknownProtocol(protocolId);
        epochId = EPOCHS.currentEpoch();
        amount = asset.balanceOf(receiver);
        if (amount == 0) return (0, epochId);
        uint256 before = asset.balanceOf(VAULT);
        IRevenueReceiver(receiver).forward(asset, VAULT, amount);
        if (asset.balanceOf(VAULT) - before != amount) revert UnsupportedAsset(asset);
        contributed[protocolId][asset][epochId] += amount;
        totalContributed[protocolId][asset] += amount;
        emit RevenueContributed(protocolId, asset, amount, epochId);
    }

    /// @notice Returns a token that is not revenue (never qualified) from a receiver, without attribution.
    function rescue(uint256 protocolId, IERC20 asset, address to) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (qualified[asset]) revert AssetQualifiedUseSweep();
        if (to == address(0)) revert ZeroAddress();
        address receiver = REGISTRY.receiverOf(protocolId);
        if (receiver == address(0)) revert UnknownProtocol(protocolId);
        uint256 amount = asset.balanceOf(receiver);
        IRevenueReceiver(receiver).forward(asset, to, amount);
        emit Rescued(protocolId, asset, to, amount);
    }
}
