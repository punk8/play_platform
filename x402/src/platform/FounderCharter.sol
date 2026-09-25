// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @title FounderCharter: the Charter of a House on the Playpot platform.
/// @notice One non-transferable ERC-721 per House, minted only by the registry, carrying the hash of the rights
/// manifest in force when it was issued and whether the House was founded in the founding sale.
/// @dev Version 1 forbids every transfer and every approval (P3-HOUSE-SEAT-CONTRACT section 3): a House is an
/// identity, not an asset. There is no burn and no admin path to an owner, a manifest hash or a founding flag.
/// Making Charters movable is a new version of this contract, not a switch in it.
contract FounderCharter is ERC721 {
    error ZeroAddress();
    error RegistryAlreadySet();
    error NotRegistry();
    error NotDeployer();
    error TransferDisabled();

    event RegistrySet(address indexed registry);
    event CharterIssued(uint256 indexed houseId, address indexed owner, bytes32 rightsManifestHash, bool founding);

    /// @notice The only address that may issue a Charter; set once, by the deployer, before any House exists.
    address public registry;

    /// @notice The account that deployed this contract, and the only one that may name the registry. Without it
    /// `setRegistry` was open to anyone once: a watcher could name itself between the deployment and the wiring and
    /// then issue Charters.
    address public immutable DEPLOYER;

    mapping(uint256 houseId => bytes32) internal _rightsManifestHash;
    mapping(uint256 houseId => bool) internal _founding;

    constructor(string memory name_, string memory symbol_) ERC721(name_, symbol_) {
        DEPLOYER = msg.sender;
    }

    function setRegistry(address registry_) external {
        if (msg.sender != DEPLOYER) revert NotDeployer();
        if (registry != address(0)) revert RegistryAlreadySet();
        if (registry_ == address(0)) revert ZeroAddress();
        registry = registry_;
        emit RegistrySet(registry_);
    }

    /// @notice Mints the Charter of `houseId` to `owner`. Only the registry, which enforces one House per address.
    function issue(address owner, uint256 houseId, bytes32 rightsManifestHash_, bool founding_) external {
        if (msg.sender != registry) revert NotRegistry();
        _rightsManifestHash[houseId] = rightsManifestHash_;
        _founding[houseId] = founding_;
        // `_mint`, not `_safeMint`: a Charter cannot move, so it cannot be lost by a holder that has no ERC-721
        // receiver hook (a plain multisig, a bare contract), and registration never calls out to the new owner.
        _mint(owner, houseId);
        emit CharterIssued(houseId, owner, rightsManifestHash_, founding_);
    }

    /// @notice The rights manifest this Charter was issued under; a later manifest never changes it.
    function rightsManifestHashOf(uint256 houseId) external view returns (bytes32) {
        _requireOwned(houseId);
        return _rightsManifestHash[houseId];
    }

    function foundingOf(uint256 houseId) external view returns (bool) {
        _requireOwned(houseId);
        return _founding[houseId];
    }

    // ============ transfers are disabled ============

    /// @dev Minting (`from == address(0)`) is the only movement; everything else reverts, including a burn.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (_ownerOf(tokenId) != address(0) || to == address(0)) revert TransferDisabled();
        return super._update(to, tokenId, auth);
    }

    function approve(address, uint256) public pure override {
        revert TransferDisabled();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert TransferDisabled();
    }

    function transferFrom(address, address, uint256) public pure override {
        revert TransferDisabled();
    }

    function safeTransferFrom(address, address, uint256, bytes memory) public pure override {
        revert TransferDisabled();
    }
}
