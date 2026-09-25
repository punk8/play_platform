// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {IPOTSupply} from "./interfaces/IPOTSupply.sol";
import {GenesisAllocator} from "./GenesisAllocator.sol";

/// @title POTToken: the Playpot platform token.
/// @notice The genesis supply is minted once, in the constructor, to a `GenesisAllocator` built from the
/// frozen allocation table. Afterwards the only way new tokens can appear is through the issuance
/// controller (the Bond path of V0.4, deployed later): the admin (Timelock) names that controller exactly
/// once, and until it does nobody can mint. Every mint and every commitment must fit under
/// `maxSupplyEffective`, which starts at the configured maximum and falls permanently with every burn, so
/// a burned token can never be minted back. Not upgradeable.
/// @dev `completeSupply()` is the V0.4 `S_complete`: minted supply plus commitments not yet minted.
contract POTToken is ERC20, ERC20Burnable, ERC20Permit, IPOTSupply {
    error ZeroAddress();
    error InvalidGenesis();
    error NotAdmin();
    error IssuanceControllerAlreadySet();
    error NotIssuanceController();
    error SupplyCapExceeded(uint256 requested, uint256 available);
    error CommitmentUnderflow();

    event IssuanceControllerSet(address indexed controller);
    event SupplyCommitted(uint256 amount, uint256 committedNotMinted);
    event SupplyUncommitted(uint256 amount, uint256 committedNotMinted);
    event MaxSupplyReduced(uint256 burned, uint256 maxSupplyEffective);

    address public immutable ADMIN;
    address public immutable GENESIS_ALLOCATOR;
    uint256 public immutable GENESIS_SUPPLY;

    uint256 public maxSupplyEffective;
    uint256 public committedNotMinted;
    address public issuanceController;

    constructor(
        string memory name_,
        string memory symbol_,
        uint256 genesisSupply,
        uint256 maxSupplyEffective_,
        address admin,
        GenesisAllocator.Line[] memory table,
        bytes32 tableHash
    ) ERC20(name_, symbol_) ERC20Permit(name_) {
        if (admin == address(0)) revert ZeroAddress();
        if (genesisSupply == 0 || genesisSupply > maxSupplyEffective_) revert InvalidGenesis();
        ADMIN = admin;
        GENESIS_SUPPLY = genesisSupply;
        maxSupplyEffective = maxSupplyEffective_;
        GenesisAllocator allocator = new GenesisAllocator(IERC20(address(this)), table, tableHash, genesisSupply);
        GENESIS_ALLOCATOR = address(allocator);
        _mint(address(allocator), genesisSupply);
    }

    modifier onlyIssuanceController() {
        if (msg.sender == address(0) || msg.sender != issuanceController) revert NotIssuanceController();
        _;
    }

    /// @notice Names the single contract allowed to mint. Only the admin, only once.
    function setIssuanceController(address controller) external {
        if (msg.sender != ADMIN) revert NotAdmin();
        if (controller == address(0)) revert ZeroAddress();
        if (issuanceController != address(0)) revert IssuanceControllerAlreadySet();
        issuanceController = controller;
        emit IssuanceControllerSet(controller);
    }

    /// @notice Reserves future supply (a bond sold but not yet vested). Counts toward the cap immediately.
    function commit(uint256 amount) external onlyIssuanceController {
        uint256 available = _available();
        if (amount > available) revert SupplyCapExceeded(amount, available);
        committedNotMinted += amount;
        emit SupplyCommitted(amount, committedNotMinted);
    }

    function uncommit(uint256 amount) external onlyIssuanceController {
        if (amount > committedNotMinted) revert CommitmentUnderflow();
        committedNotMinted -= amount;
        emit SupplyUncommitted(amount, committedNotMinted);
    }

    /// @notice Mints against existing commitments first; anything beyond them must still fit under the cap.
    function mint(address to, uint256 amount) external onlyIssuanceController {
        uint256 fromCommitted = amount < committedNotMinted ? amount : committedNotMinted;
        committedNotMinted -= fromCommitted;
        _mint(to, amount);
    }

    function completeSupply() external view returns (uint256) {
        return totalSupply() + committedNotMinted;
    }

    function _available() internal view returns (uint256) {
        uint256 used = totalSupply() + committedNotMinted;
        return used >= maxSupplyEffective ? 0 : maxSupplyEffective - used;
    }

    /// @dev Mints are capped by the effective maximum less commitments; burns lower that maximum for good.
    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0)) {
            uint256 available = _available();
            if (value > available) revert SupplyCapExceeded(value, available);
        }
        if (to == address(0)) {
            maxSupplyEffective -= value;
            emit MaxSupplyReduced(value, maxSupplyEffective);
        }
        super._update(from, to, value);
    }
}
