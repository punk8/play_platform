// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IEpochManager} from "./interfaces/IEpochManager.sol";
import {ICapitalAllocationController} from "./interfaces/ICapitalAllocationController.sol";
import {RewardReserve} from "./RewardReserve.sol";
import {RewardDistributor} from "./RewardDistributor.sol";

/// @title RewardRootManager: the `pol-reward-v1` root domain of the Playpot platform.
/// @notice A publisher proposes a root for a closed epoch; the proposal atomically reserves the root's total in
/// the capital allocation controller (App or LaunchApp bucket). During the challenge period the guardian, the
/// proposer or the admin may void it, which returns the reservation. After the period the confirmer (multisig)
/// confirms: the reservation becomes permanent, the reserve releases exactly that amount to the distributor,
/// and the leaves become claimable according to the root's tranche schedule. Nothing here mints, and a root's
/// amounts cannot be edited after confirmation (V0.4 p28).
contract RewardRootManager is AccessControl {
    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    bytes32 public constant CONFIRMER_ROLE = keccak256("CONFIRMER_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    enum RootStatus {
        None,
        Proposed,
        Voided,
        Confirmed
    }

    /// @dev What the engine publishes; `expectedLedgerVersion` is the controller version its numbers were read at.
    struct RootInput {
        uint256 rootId;
        uint64 epochId;
        uint256 protocolId;
        ICapitalAllocationController.Bucket bucket;
        uint256 total;
        uint256 leafCount;
        bytes32 merkleRoot;
        bytes32 snapshotHash;
        bytes32 calculationVersion;
        bytes32 rightsVersion;
        bytes32 eligibilityVersion;
        uint256 scheduleId;
        uint64 expectedLedgerVersion;
    }

    /// @dev V0.4 p28 root fields plus what the distributor needs. `bucket` is the `budgetId`.
    struct Root {
        RootStatus status;
        uint64 chainId;
        uint64 epochId;
        uint64 proposedAt;
        uint64 challengeDeadline;
        uint64 confirmedAt;
        ICapitalAllocationController.Bucket bucket;
        uint256 protocolId;
        uint256 reservationId;
        uint256 total;
        uint256 leafCount;
        bytes32 merkleRoot;
        bytes32 snapshotHash;
        bytes32 calculationVersion;
        bytes32 rightsVersion;
        bytes32 eligibilityVersion;
        bytes32 assetTotalsHash;
        uint256 scheduleId;
        address proposer;
    }

    error ZeroAddress();
    error InvalidConfig();
    error InvalidRootId(uint256 expected);
    error InvalidRoot();
    error InvalidBucket(ICapitalAllocationController.Bucket bucket);
    error EpochNotClosed(uint64 epochId);
    error UnknownSchedule(uint256 scheduleId);
    error InvalidSchedule();
    error InsufficientReserve(uint256 needed, uint256 held);
    error DuplicateRoot(uint256 existingRootId);
    error UnknownRoot(uint256 rootId);
    error NotProposed(uint256 rootId);
    error NotAuthorizedToVoid();
    error ChallengePeriodOpen(uint64 challengeDeadline);
    error RootNotConfirmed(uint256 rootId);
    error InvalidTranche();

    event ScheduleRegistered(uint256 indexed scheduleId, uint64[] delays);
    event RewardRootProposed(
        uint256 indexed rootId,
        uint64 indexed epochId,
        uint256 indexed protocolId,
        ICapitalAllocationController.Bucket bucket,
        uint256 reservationId,
        bytes32 merkleRoot,
        uint256 total,
        uint64 challengeDeadline
    );
    event RewardRootVoided(uint256 indexed rootId, address indexed by);
    event RewardRootConfirmed(uint256 indexed rootId, uint256 indexed reservationId, uint256 total, uint64 confirmedAt);

    ICapitalAllocationController public immutable CONTROLLER;
    IEpochManager public immutable EPOCHS;
    RewardReserve public immutable RESERVE;
    IERC20 public immutable ASSET;
    RewardDistributor public immutable DISTRIBUTOR;
    uint64 public immutable CHALLENGE_PERIOD;

    uint256 public rootCount;
    uint256 public scheduleCount;
    mapping(uint256 rootId => Root) internal _roots;
    /// @dev One live root per (protocolId, epochId, bucket); voiding frees the key.
    mapping(bytes32 key => uint256 rootId) public activeRootOf;
    mapping(uint256 scheduleId => uint64[]) internal _schedules;

    constructor(
        address timelock,
        address guardian,
        ICapitalAllocationController controller,
        RewardReserve reserve,
        uint64 challengePeriod
    ) {
        if (
            timelock == address(0) || guardian == address(0) || address(controller) == address(0)
                || address(reserve) == address(0)
        ) revert ZeroAddress();
        if (challengePeriod == 0) revert InvalidConfig();
        CONTROLLER = controller;
        EPOCHS = controller.EPOCHS();
        RESERVE = reserve;
        ASSET = reserve.POT();
        CHALLENGE_PERIOD = challengePeriod;
        DISTRIBUTOR = new RewardDistributor(this, ASSET);
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
        uint64[] memory single = new uint64[](1);
        _registerSchedule(single);
    }

    // ============ schedules (admin) ============

    /// @notice Registers a tranche schedule: delays after confirmation, non-decreasing, one per tranche.
    function registerSchedule(uint64[] calldata delays) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint256 id) {
        return _registerSchedule(delays);
    }

    // ============ lifecycle ============

    /// @notice Publishes a root for a closed epoch and reserves its total. The root id must be the next one so
    /// that the leaves (which embed it) were built for exactly this slot.
    function propose(RootInput calldata input) external onlyRole(PUBLISHER_ROLE) returns (uint256 reservationId) {
        uint256 expected = rootCount + 1;
        if (input.rootId != expected) revert InvalidRootId(expected);
        if (input.total == 0 || input.merkleRoot == bytes32(0) || input.leafCount == 0) revert InvalidRoot();
        if (input.epochId == 0 || input.epochId >= EPOCHS.currentEpoch()) revert EpochNotClosed(input.epochId);
        if (
            input.bucket != ICapitalAllocationController.Bucket.App
                && input.bucket != ICapitalAllocationController.Bucket.LaunchApp
        ) revert InvalidBucket(input.bucket);
        if (input.scheduleId == 0 || input.scheduleId > scheduleCount) revert UnknownSchedule(input.scheduleId);
        uint256 held = RESERVE.balance();
        if (held < input.total) revert InsufficientReserve(input.total, held);
        bytes32 key = rootKey(input.protocolId, input.epochId, input.bucket);
        uint256 existing = activeRootOf[key];
        if (existing != 0) revert DuplicateRoot(existing);

        reservationId =
            CONTROLLER.reserve(input.bucket, input.protocolId, input.total, input.epochId, input.expectedLedgerVersion);
        rootCount = expected;
        uint64 deadline = uint64(block.timestamp) + CHALLENGE_PERIOD;
        Root storage r = _roots[expected];
        r.status = RootStatus.Proposed;
        r.chainId = uint64(block.chainid);
        r.epochId = input.epochId;
        r.proposedAt = uint64(block.timestamp);
        r.challengeDeadline = deadline;
        r.bucket = input.bucket;
        r.protocolId = input.protocolId;
        r.reservationId = reservationId;
        r.total = input.total;
        r.leafCount = input.leafCount;
        r.merkleRoot = input.merkleRoot;
        r.snapshotHash = input.snapshotHash;
        r.calculationVersion = input.calculationVersion;
        r.rightsVersion = input.rightsVersion;
        r.eligibilityVersion = input.eligibilityVersion;
        r.assetTotalsHash = keccak256(abi.encode(address(ASSET), input.total));
        r.scheduleId = input.scheduleId;
        r.proposer = msg.sender;
        activeRootOf[key] = expected;
        emit RewardRootProposed(
            expected,
            input.epochId,
            input.protocolId,
            input.bucket,
            reservationId,
            input.merkleRoot,
            input.total,
            deadline
        );
    }

    /// @notice Withdraws an unconfirmed root; the reservation goes back to its bucket and month.
    function void(uint256 rootId) external {
        Root storage r = _roots[rootId];
        if (r.status == RootStatus.None) revert UnknownRoot(rootId);
        if (r.status != RootStatus.Proposed) revert NotProposed(rootId);
        if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && msg.sender != r.proposer)
        {
            revert NotAuthorizedToVoid();
        }
        r.status = RootStatus.Voided;
        activeRootOf[rootKey(r.protocolId, r.epochId, r.bucket)] = 0;
        CONTROLLER.release(r.reservationId, CONTROLLER.ledgerVersion());
        emit RewardRootVoided(rootId, msg.sender);
    }

    /// @notice Confirms a root once its challenge period is over: the commitment becomes permanent, the reserve
    /// releases the reservation to the distributor, and claims open per the schedule.
    function confirm(uint256 rootId) external onlyRole(CONFIRMER_ROLE) {
        Root storage r = _roots[rootId];
        if (r.status == RootStatus.None) revert UnknownRoot(rootId);
        if (r.status != RootStatus.Proposed) revert NotProposed(rootId);
        if (block.timestamp < r.challengeDeadline) revert ChallengePeriodOpen(r.challengeDeadline);
        uint256 held = RESERVE.balance();
        if (held < r.total) revert InsufficientReserve(r.total, held);
        r.status = RootStatus.Confirmed;
        r.confirmedAt = uint64(block.timestamp);
        CONTROLLER.confirm(r.reservationId, CONTROLLER.ledgerVersion());
        uint256 amount = RESERVE.release(r.reservationId, address(DISTRIBUTOR));
        DISTRIBUTOR.fund(rootId, amount);
        emit RewardRootConfirmed(rootId, r.reservationId, amount, r.confirmedAt);
    }

    // ============ views ============

    function rootOf(uint256 rootId) external view returns (Root memory) {
        return _roots[rootId];
    }

    function rootKey(uint256 protocolId, uint64 epochId, ICapitalAllocationController.Bucket bucket)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(protocolId, epochId, bucket));
    }

    function scheduleOf(uint256 scheduleId) external view returns (uint64[] memory) {
        return _schedules[scheduleId];
    }

    /// @notice When tranche `trancheId` of a confirmed root becomes claimable.
    function trancheUnlockTime(uint256 rootId, uint256 trancheId) external view returns (uint256) {
        Root storage r = _roots[rootId];
        if (r.status != RootStatus.Confirmed) revert RootNotConfirmed(rootId);
        uint64[] storage delays = _schedules[r.scheduleId];
        if (trancheId >= delays.length) revert InvalidTranche();
        return uint256(r.confirmedAt) + delays[trancheId];
    }

    // ============ internals ============

    function _registerSchedule(uint64[] memory delays) internal returns (uint256 id) {
        if (delays.length == 0) revert InvalidSchedule();
        for (uint256 i = 1; i < delays.length; i++) {
            if (delays[i] < delays[i - 1]) revert InvalidSchedule();
        }
        id = ++scheduleCount;
        _schedules[id] = delays;
        emit ScheduleRegistered(id, delays);
    }
}
