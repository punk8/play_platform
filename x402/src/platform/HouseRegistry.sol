// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {FounderCharter} from "./FounderCharter.sol";

/// @title HouseRegistry: one House per address on the Playpot platform.
/// @notice Registers a House, mints its Charter and records the rights manifest in force at that moment. A later
/// manifest binds later Houses only; nothing an admin can do changes a House that already exists.
/// @dev The registrar role is the founding sale (and the Timelock in a rehearsal); the guardian can only pause
/// new Houses; the admin (Timelock) unpauses and sets the manifest for the future
/// (P3-HOUSE-SEAT-CONTRACT section 4).
contract HouseRegistry is AccessControl, Pausable {
    bytes32 public constant REGISTRAR_ROLE = keccak256("REGISTRAR_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    struct House {
        address owner;
        bytes32 rightsManifestHash;
        uint32 manifestVersion;
        bool founding;
        uint64 createdAt;
    }

    error ZeroAddress();
    error InvalidManifest();
    error HouseExists(address owner, uint256 houseId);
    error UnknownHouse(uint256 houseId);

    event HouseRegistered(
        uint256 indexed houseId, address indexed owner, uint32 indexed manifestVersion, bool founding
    );
    event RightsManifestSet(uint32 indexed version, bytes32 hash);

    FounderCharter public immutable CHARTER;

    /// @notice The manifest that binds the next House; existing Houses keep the one they were issued with.
    bytes32 public rightsManifestHash;
    uint32 public manifestVersion;
    uint256 public houseCount;

    /// @notice 0 when the address has no House; ids start at 1.
    mapping(address owner => uint256 houseId) public houseIdOf;

    mapping(uint256 houseId => House) internal _houses;

    constructor(address timelock, address guardian, FounderCharter charter, bytes32 rightsManifestHash_) {
        if (timelock == address(0) || guardian == address(0) || address(charter) == address(0)) revert ZeroAddress();
        if (rightsManifestHash_ == bytes32(0)) revert InvalidManifest();
        CHARTER = charter;
        rightsManifestHash = rightsManifestHash_;
        manifestVersion = 1;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(REGISTRAR_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
        emit RightsManifestSet(1, rightsManifestHash_);
    }

    /// @notice Creates the House of `owner` and mints its Charter. One House per address, ever.
    function register(address owner, bool founding)
        external
        onlyRole(REGISTRAR_ROLE)
        whenNotPaused
        returns (uint256 houseId)
    {
        if (owner == address(0)) revert ZeroAddress();
        uint256 existing = houseIdOf[owner];
        if (existing != 0) revert HouseExists(owner, existing);
        houseId = ++houseCount;
        houseIdOf[owner] = houseId;
        _houses[houseId] = House({
            owner: owner,
            rightsManifestHash: rightsManifestHash,
            manifestVersion: manifestVersion,
            founding: founding,
            createdAt: uint64(block.timestamp)
        });
        // The registry's own record is logged before the charter is asked to mint, so no external call ever sits
        // between this contract's state and its event.
        emit HouseRegistered(houseId, owner, manifestVersion, founding);
        CHARTER.issue(owner, houseId, rightsManifestHash, founding);
    }

    /// @notice Records the manifest for Houses registered from now on. It never reaches an existing House.
    function setRightsManifest(bytes32 hash) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (hash == bytes32(0) || hash == rightsManifestHash) revert InvalidManifest();
        rightsManifestHash = hash;
        uint32 version = ++manifestVersion;
        emit RightsManifestSet(version, hash);
    }

    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function houseOf(uint256 houseId) external view returns (House memory) {
        House memory house = _houses[houseId];
        if (house.owner == address(0)) revert UnknownHouse(houseId);
        return house;
    }

    /// @notice The House of `owner`, or a zeroed struct when it has none; for callers that must not revert.
    function houseOfOwner(address owner) external view returns (House memory) {
        return _houses[houseIdOf[owner]];
    }
}
