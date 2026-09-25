// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {L2Block} from "./lib/L2Block.sol";

/// @title NAVRegistry: the external backing behind one `$POT`, recorded so it cannot be quietly restated.
/// @notice A snapshot says what the protocol's qualified external assets were over a block range, what it owed
/// externally, what the complete supply was, and therefore `b = A / S_complete`. Stage 5 may not mint unless
/// `b_after >= b_guard`, so the point of this contract is that `b` cannot be inflated and history cannot be
/// rewritten — not that the figure is flattering.
/// @dev The chain cannot check a past block's prices; the challenge period and the published evidence are for
/// that. What it does check, on every proposal, is that the numbers agree with each other: a publisher cannot
/// state a `b` of its own choosing (P3-NAV-CONTRACT sections 3–4).
contract NAVRegistry is AccessControl {
    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    bytes32 public constant CONFIRMER_ROLE = keccak256("CONFIRMER_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    /// @notice `b` is carried at 18 decimals: backing per whole `$POT`, in the accounting unit.
    uint256 public constant SCALE = 1e18;

    enum Status {
        None,
        Proposed,
        Confirmed,
        Voided
    }

    struct SnapshotInput {
        uint256 expectedId;
        uint64 epochId;
        uint64 fromBlock;
        uint64 toBlock;
        uint256 externalAssets;
        uint256 externalLiabilities;
        uint256 completeSupply;
        /// @dev `keccak256` of the published evidence file: holdings, prices, sources, LP legs, exclusions.
        bytes32 inputsHash;
        bytes32 algorithmVersion;
    }

    struct Snapshot {
        uint256 chainId;
        uint64 epochId;
        uint64 fromBlock;
        uint64 toBlock;
        uint256 externalAssets;
        uint256 externalLiabilities;
        uint256 netAssets;
        uint256 completeSupply;
        uint256 backingPerPot;
        bytes32 inputsHash;
        bytes32 algorithmVersion;
        uint64 proposedAt;
        uint64 challengeDeadline;
        uint64 confirmedAt;
        address proposer;
        Status status;
    }

    error ZeroAddress();
    error InvalidConfig();
    error InvalidId(uint256 expected);
    error InvalidRange(uint64 fromBlock, uint64 toBlock);
    error NotAfterLastSnapshot(uint64 lastToBlock);
    error InsolventInput(uint256 assets, uint256 liabilities);
    error NoSupply();
    error MissingEvidence();
    error UnknownSnapshot(uint256 id);
    error NotProposed(uint256 id);
    error NotAuthorizedToVoid();
    error ChallengePeriodOpen(uint64 challengeDeadline);
    error NoValidSnapshot();

    event NAVProposed(
        uint256 indexed id, uint64 indexed epochId, uint256 netAssets, uint256 completeSupply, uint256 backingPerPot
    );
    event NAVVoided(uint256 indexed id, address indexed by);
    event NAVConfirmed(uint256 indexed id, uint256 backingPerPot, uint64 confirmedAt);

    /// @notice How long a proposed snapshot stays open to challenge before it can be confirmed.
    uint256 public immutable CHALLENGE_PERIOD;

    uint256 public snapshotCount;
    /// @notice The last confirmed snapshot; 0 until one is.
    uint256 public latestConfirmed;
    /// @notice The highest `toBlock` any confirmed snapshot has covered. History only moves forward.
    uint64 public lastToBlock;

    mapping(uint256 id => Snapshot) internal _snapshots;

    constructor(address timelock, address guardian, uint256 challengePeriod) {
        if (timelock == address(0) || guardian == address(0)) revert ZeroAddress();
        if (challengePeriod == 0) revert InvalidConfig();
        CHALLENGE_PERIOD = challengePeriod;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    /// @notice Records a NAV snapshot. The arithmetic is re-done here from the input's own figures, so the
    /// stated backing is the one the stated assets and supply produce, and nothing else.
    function propose(SnapshotInput calldata input) external onlyRole(PUBLISHER_ROLE) returns (uint256 id) {
        id = snapshotCount + 1;
        if (input.expectedId != id) revert InvalidId(id);
        // A snapshot describes blocks that exist. A `toBlock` in the future would also make every treasury outflow
        // until then invisible to PlatformReservations, which measures outflows since the snapshot's last block.
        // The range is in the chain's own block numbers, the ones the operator read it at; on an Arbitrum chain
        // `block.number` is the parent chain's, and comparing against it refused every snapshot (L2Block).
        if (input.toBlock <= input.fromBlock || input.toBlock >= L2Block.number()) {
            revert InvalidRange(input.fromBlock, input.toBlock);
        }
        if (input.toBlock <= lastToBlock) revert NotAfterLastSnapshot(lastToBlock);
        if (input.completeSupply == 0) revert NoSupply();
        if (input.externalLiabilities > input.externalAssets) {
            revert InsolventInput(input.externalAssets, input.externalLiabilities);
        }
        if (input.inputsHash == bytes32(0) || input.algorithmVersion == bytes32(0)) revert MissingEvidence();
        uint256 netAssets = input.externalAssets - input.externalLiabilities;
        snapshotCount = id;
        _snapshots[id] = Snapshot({
            chainId: block.chainid,
            epochId: input.epochId,
            fromBlock: input.fromBlock,
            toBlock: input.toBlock,
            externalAssets: input.externalAssets,
            externalLiabilities: input.externalLiabilities,
            netAssets: netAssets,
            completeSupply: input.completeSupply,
            backingPerPot: (netAssets * SCALE) / input.completeSupply,
            inputsHash: input.inputsHash,
            algorithmVersion: input.algorithmVersion,
            proposedAt: uint64(block.timestamp),
            challengeDeadline: uint64(block.timestamp + CHALLENGE_PERIOD),
            confirmedAt: 0,
            proposer: msg.sender,
            status: Status.Proposed
        });
        emit NAVProposed(id, input.epochId, netAssets, input.completeSupply, _snapshots[id].backingPerPot);
    }

    function void(uint256 id) external {
        Snapshot storage snapshot = _load(id);
        if (snapshot.status != Status.Proposed) revert NotProposed(id);
        if (
            !hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)
                && msg.sender != snapshot.proposer
        ) revert NotAuthorizedToVoid();
        snapshot.status = Status.Voided;
        emit NAVVoided(id, msg.sender);
    }

    /// @notice The multisig's decision after the challenge window. A confirmed snapshot never changes again.
    function confirm(uint256 id) external onlyRole(CONFIRMER_ROLE) {
        Snapshot storage snapshot = _load(id);
        if (snapshot.status != Status.Proposed) revert NotProposed(id);
        if (block.timestamp < snapshot.challengeDeadline) revert ChallengePeriodOpen(snapshot.challengeDeadline);
        snapshot.status = Status.Confirmed;
        snapshot.confirmedAt = uint64(block.timestamp);
        latestConfirmed = id;
        lastToBlock = snapshot.toBlock;
        emit NAVConfirmed(id, snapshot.backingPerPot, snapshot.confirmedAt);
    }

    // ============ views ============

    function snapshotOf(uint256 id) external view returns (Snapshot memory) {
        Snapshot memory snapshot = _snapshots[id];
        if (snapshot.status == Status.None) revert UnknownSnapshot(id);
        return snapshot;
    }

    /// @notice The most recent confirmed snapshot, if it is younger than `maxAge`. A stale or missing one is a
    /// refusal, never a number: stage 5 asks this, and an answer that does not exist must stop an issuance
    /// rather than let a forgotten figure stand in for a current one.
    function latestValid(uint256 maxAge) external view returns (Snapshot memory) {
        uint256 id = latestConfirmed;
        if (id == 0) revert NoValidSnapshot();
        // `latestConfirmed` is written only by `confirm`, and a confirmed snapshot never changes again (`void` takes
        // proposed ones only), so the snapshot it names is confirmed by construction; a status check here could
        // never fail, and a branch no test can reach is one no mutation can defend (AUDIT-PACKAGE.md 6.3).
        Snapshot memory snapshot = _snapshots[id];
        if (block.timestamp > uint256(snapshot.confirmedAt) + maxAge) revert NoValidSnapshot();
        return snapshot;
    }

    /// @notice The backing per whole `$POT` from the latest valid snapshot, at 18 decimals.
    function backingPerPot(uint256 maxAge) external view returns (uint256) {
        return this.latestValid(maxAge).backingPerPot;
    }

    function _load(uint256 id) internal view returns (Snapshot storage) {
        Snapshot storage snapshot = _snapshots[id];
        if (snapshot.status == Status.None) revert UnknownSnapshot(id);
        return snapshot;
    }
}
