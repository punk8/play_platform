// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IProtocolRegistry} from "./interfaces/IProtocolRegistry.sol";

/// @title ProtocolRegistry: the list of dApps that contribute revenue to the Playpot platform.
/// @notice Each registration freezes the agreement (hashes, contribution rate, term, settlement policy) under a
/// config version and creates the dApp's own `RevenueReceiver` clone. The registrar role (Timelock) registers
/// and updates; the guardian can only pause new registrations; the admin (Timelock) unpauses and sets the
/// collector once.
contract ProtocolRegistry is IProtocolRegistry, AccessControl, Pausable {
    bytes32 public constant REGISTRAR_ROLE = keccak256("REGISTRAR_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    enum SettlementPolicy {
        OnChainSplit,
        PeriodicSettlement
    }

    struct Protocol {
        address receiver;
        bytes32 agreementHash;
        bytes32 revenueScopeHash;
        uint16 contributionRateBps;
        uint64 termEnd;
        SettlementPolicy settlementPolicy;
        uint32 configVersion;
    }

    error ZeroAddress();
    error CollectorAlreadySet();
    error InvalidRate();
    error InvalidTerm();
    error UnknownProtocol(uint256 protocolId);

    event CollectorSet(address indexed collector);
    event ProtocolRegistered(uint256 indexed protocolId, address indexed receiver);
    event ProtocolConfigured(
        uint256 indexed protocolId,
        uint32 indexed configVersion,
        bytes32 agreementHash,
        bytes32 revenueScopeHash,
        uint16 contributionRateBps,
        uint64 termEnd,
        SettlementPolicy settlementPolicy
    );

    uint16 public constant MAX_RATE_BPS = 10_000;

    address public immutable RECEIVER_IMPLEMENTATION;
    address public collector;
    uint256 public protocolCount;

    mapping(uint256 protocolId => Protocol) internal _protocols;
    mapping(address receiver => uint256 protocolId) public protocolIdOf;

    constructor(address timelock, address guardian, address receiverImplementation) {
        if (timelock == address(0) || guardian == address(0) || receiverImplementation == address(0)) {
            revert ZeroAddress();
        }
        RECEIVER_IMPLEMENTATION = receiverImplementation;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(REGISTRAR_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    /// @notice Points every receiver at the collector; can only be done once.
    function setCollector(address newCollector) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newCollector == address(0)) revert ZeroAddress();
        if (collector != address(0)) revert CollectorAlreadySet();
        collector = newCollector;
        emit CollectorSet(newCollector);
    }

    /// @notice Registers a dApp and creates its receiver; the receiver address is the attribution key.
    function register(
        bytes32 agreementHash,
        bytes32 revenueScopeHash,
        uint16 contributionRateBps,
        uint64 termEnd,
        SettlementPolicy settlementPolicy
    ) external onlyRole(REGISTRAR_ROLE) whenNotPaused returns (uint256 protocolId, address receiver) {
        _validate(contributionRateBps, termEnd);
        protocolId = ++protocolCount;
        receiver = Clones.cloneWithImmutableArgs(RECEIVER_IMPLEMENTATION, abi.encode(address(this), protocolId));
        _protocols[protocolId] = Protocol({
            receiver: receiver,
            agreementHash: agreementHash,
            revenueScopeHash: revenueScopeHash,
            contributionRateBps: contributionRateBps,
            termEnd: termEnd,
            settlementPolicy: settlementPolicy,
            configVersion: 1
        });
        protocolIdOf[receiver] = protocolId;
        emit ProtocolRegistered(protocolId, receiver);
        emit ProtocolConfigured(
            protocolId, 1, agreementHash, revenueScopeHash, contributionRateBps, termEnd, settlementPolicy
        );
    }

    /// @notice Replaces the agreement of a registered dApp under a new config version; the receiver never changes.
    function updateConfig(
        uint256 protocolId,
        bytes32 agreementHash,
        bytes32 revenueScopeHash,
        uint16 contributionRateBps,
        uint64 termEnd,
        SettlementPolicy settlementPolicy
    ) external onlyRole(REGISTRAR_ROLE) {
        Protocol storage p = _protocols[protocolId];
        if (p.receiver == address(0)) revert UnknownProtocol(protocolId);
        _validate(contributionRateBps, termEnd);
        p.agreementHash = agreementHash;
        p.revenueScopeHash = revenueScopeHash;
        p.contributionRateBps = contributionRateBps;
        p.termEnd = termEnd;
        p.settlementPolicy = settlementPolicy;
        p.configVersion += 1;
        emit ProtocolConfigured(
            protocolId, p.configVersion, agreementHash, revenueScopeHash, contributionRateBps, termEnd, settlementPolicy
        );
    }

    /// @notice The guardian may stop new registrations; nothing else is paused.
    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function getProtocol(uint256 protocolId) external view returns (Protocol memory p) {
        p = _protocols[protocolId];
        if (p.receiver == address(0)) revert UnknownProtocol(protocolId);
    }

    function receiverOf(uint256 protocolId) external view returns (address) {
        return _protocols[protocolId].receiver;
    }

    function _validate(uint16 contributionRateBps, uint64 termEnd) internal view {
        if (contributionRateBps > MAX_RATE_BPS) revert InvalidRate();
        if (termEnd <= block.timestamp) revert InvalidTerm();
    }
}
