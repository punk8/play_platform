// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {EpochManager} from "./EpochManager.sol";
import {SeatController} from "./SeatController.sol";
import {ISeatPowerHook} from "./interfaces/ISeatPowerHook.sol";

/// @title SeatPowerController: seat power, integrated over time.
/// @notice `power(position, [a, b)) = Σ activeEligibleSeats(t) dt`, in half-open intervals, split at the epoch
/// edges. The seat ledger calls `checkpoint` **before** it changes anything, so the rate that applied to the
/// interval that just ended is exactly what it passes; the open tail since the last checkpoint is read live from
/// the ledger, so a reader never sees a stale figure and a stored figure never needs correcting.
/// @dev The only writers are the ledger's hook and the permissionless `poke`, and both can add only the time that
/// has actually passed. No role can add, remove or edit seat power — there is no function for it
/// (P3-SEAT-POWER-CONTRACT).
contract SeatPowerController is AccessControl, ISeatPowerHook {
    error ZeroAddress();
    error NotTheSeatLedger(address caller);
    error InvalidEligibility();

    event Checkpointed(uint256 indexed positionId, uint256 eligibleSeats, uint256 from, uint256 to, uint256 added);
    event EligibilitySet(uint32 indexed version, bytes32 attestationRoot, bytes32 rulesHash);

    SeatController public immutable SEATS;
    EpochManager public immutable EPOCHS;

    /// @notice The version of the attestation set a distribution may bind to; 0 until one is recorded.
    uint32 public eligibilityVersion;
    bytes32 public attestationRoot;
    bytes32 public eligibilityRulesHash;

    /// @notice The moment a position's stored power runs to. Everything after it is the open tail.
    mapping(uint256 positionId => uint256) public checkpointedThrough;
    mapping(uint256 positionId => uint256) public positionPowerStored;
    mapping(uint256 positionId => mapping(uint64 epochId => uint256)) public positionEpochPower;
    mapping(uint256 houseId => uint256) public housePowerStored;
    mapping(uint256 houseId => mapping(uint64 epochId => uint256)) public houseEpochPower;
    mapping(uint64 epochId => uint256) public epochPower;
    /// @notice The eligibility version in force when an epoch first accrued.
    mapping(uint64 epochId => uint32) public epochEligibilityVersion;
    /// @notice True when an epoch accrued under more than one eligibility version.
    mapping(uint64 epochId => bool) public epochVersionMixed;

    constructor(address timelock, SeatController seats, EpochManager epochs) {
        if (timelock == address(0) || address(seats) == address(0) || address(epochs) == address(0)) {
            revert ZeroAddress();
        }
        SEATS = seats;
        EPOCHS = epochs;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
    }

    // ============ accrual ============

    /// @notice Called by the seat ledger immediately before a position's earning seats change.
    function checkpoint(uint256 positionId, uint256 eligibleSeatsBefore) external {
        if (msg.sender != address(SEATS)) revert NotTheSeatLedger(msg.sender);
        _accrue(positionId, eligibleSeatsBefore);
    }

    /// @notice Accrues the time that has passed for a position, at the rate it is earning now. Changes no rate;
    /// anyone may call it, and calling it twice in the same second adds nothing.
    function poke(uint256 positionId) public {
        _accrue(positionId, SEATS.eligibleSeats(positionId));
    }

    function pokeMany(uint256[] calldata positionIds) external {
        for (uint256 i = 0; i < positionIds.length; i++) {
            poke(positionIds[i]);
        }
    }

    // ============ views ============

    /// @notice A position's power including the open tail: what it has earned up to this moment.
    function positionPower(uint256 positionId) external view returns (uint256) {
        return positionPowerStored[positionId] + _tail(positionId);
    }

    /// @notice A house's power including the open tail of every position it holds.
    function housePower(uint256 houseId) external view returns (uint256 total) {
        total = housePowerStored[houseId];
        uint256 count = SEATS.positionCount();
        for (uint256 id = 1; id <= count; id++) {
            if (SEATS.positionOf(id).houseId == houseId) total += _tail(id);
        }
    }

    /// @notice Whether every position up to `positionCount` has been accrued past the end of `epochId`, and the
    /// epoch has closed. The contract reports; it never asserts that an epoch is settled on its own.
    function isEpochSettled(uint64 epochId, uint256 positionCount) public view returns (bool) {
        uint256 end = EPOCHS.epochEnd(epochId);
        if (block.timestamp < end) return false;
        for (uint256 id = 1; id <= positionCount; id++) {
            if (checkpointedThrough[id] < end) return false;
        }
        return true;
    }

    // ============ eligibility ============

    /// @notice Records the attestation set a distribution may bind to. The attestations stay off chain; only a
    /// version, a root and the hash of the rules they were built under are kept here.
    function setEligibility(bytes32 attestationRoot_, bytes32 rulesHash) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (attestationRoot_ == bytes32(0) || rulesHash == bytes32(0)) revert InvalidEligibility();
        attestationRoot = attestationRoot_;
        eligibilityRulesHash = rulesHash;
        uint32 version = ++eligibilityVersion;
        emit EligibilitySet(version, attestationRoot_, rulesHash);
    }

    // ============ internals ============

    /// @dev Adds `[checkpointedThrough, now)` at `seatsPerSecond`, split across the epochs it spans, and moves
    /// the mark. Reverts for a position that does not exist, so nothing is ever counted for one.
    function _accrue(uint256 positionId, uint256 seatsPerSecond) internal {
        SeatController.Position memory p = SEATS.positionOf(positionId);
        uint256 to = block.timestamp;
        // A position that has not started earning only carries its mark forward; its first interval begins at
        // activation, and the ledger checkpoints it there with a rate of zero.
        if (p.activatedAt == 0) {
            checkpointedThrough[positionId] = to;
            return;
        }
        uint256 from = checkpointedThrough[positionId];
        if (from == 0) from = p.activatedAt;
        if (to <= from) return;
        checkpointedThrough[positionId] = to;
        uint256 houseId = p.houseId;
        uint256 added;
        uint256 cursor = from;
        while (cursor < to) {
            uint64 epochId = EPOCHS.epochAt(cursor);
            uint256 edge = epochId == 0 ? EPOCHS.epochStart(1) : EPOCHS.epochEnd(epochId);
            uint256 until = edge < to ? edge : to;
            uint256 slice = (until - cursor) * seatsPerSecond;
            // `epochId == 0` is time before the calendar's own start: it belongs to no epoch, so it is not power.
            if (epochId != 0 && slice > 0) {
                positionEpochPower[positionId][epochId] += slice;
                houseEpochPower[houseId][epochId] += slice;
                epochPower[epochId] += slice;
                _markVersion(epochId);
                added += slice;
            }
            cursor = until;
        }
        positionPowerStored[positionId] += added;
        housePowerStored[houseId] += added;
        emit Checkpointed(positionId, seatsPerSecond, from, to, added);
    }

    /// @dev The first version an epoch accrues under is kept; a later one flags the epoch for ever.
    function _markVersion(uint64 epochId) internal {
        uint32 current = eligibilityVersion;
        uint32 recorded = epochEligibilityVersion[epochId];
        if (recorded == 0) {
            epochEligibilityVersion[epochId] = current;
        } else if (recorded != current) {
            epochVersionMixed[epochId] = true;
        }
    }

    /// @dev What a position has earned since its mark, at the rate the ledger says it is earning now.
    function _tail(uint256 positionId) internal view returns (uint256) {
        uint256 from = checkpointedThrough[positionId];
        if (from == 0) {
            uint64 activatedAt = SEATS.positionOf(positionId).activatedAt;
            if (activatedAt == 0) return 0;
            from = activatedAt;
        }
        if (block.timestamp <= from) return 0;
        return (block.timestamp - from) * SEATS.eligibleSeats(positionId);
    }

    /// @dev Time before the epoch calendar starts belongs to no epoch and is not seat power: the calendar is
    /// what a distribution is measured in.
}
