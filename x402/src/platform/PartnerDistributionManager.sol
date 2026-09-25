// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EpochManager} from "./EpochManager.sol";
import {PartnerDistributionReserve} from "./PartnerDistributionReserve.sol";
import {PartnerDistributor} from "./PartnerDistributor.sol";

/// @title PartnerDistributionManager: the life of an operating distribution.
/// @notice A period's surplus is shared with the Houses in whatever assets the operating side holds. A root is
/// proposed, **funded**, reviewed, and only then confirmed — so nobody is ever asked to confirm a promise the
/// protocol cannot keep, because by then the assets are already in the distributor.
/// @dev The reserve and the distributor are created here, so their addresses follow from this one and there is
/// no wiring step to get wrong. Funding is reversible while a root is under review and irreversible after it is
/// confirmed; that asymmetry is the whole point of the order (P3-PARTNER-DISTRIBUTION-CONTRACT sections 1–3).
contract PartnerDistributionManager is AccessControl, ReentrancyGuard {
    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    bytes32 public constant CONFIRMER_ROLE = keccak256("CONFIRMER_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    enum Status {
        None,
        Proposed,
        Funded,
        Confirmed,
        Voided
    }

    /// @notice One asset's three figures in a root. `declared == leafTotal + remainder`, always.
    struct Line {
        uint256 declaredTotal;
        uint256 leafTotal;
        uint256 remainder;
    }

    struct RootInput {
        uint256 expectedRootId;
        uint64 epochId;
        bytes32 merkleRoot;
        bytes32 snapshotHash;
        bytes32 calculationVersion;
        bytes32 rightsVersion;
        bytes32 eligibilityVersion;
        uint256 leafCount;
        uint256 scheduleId;
        address[] assets;
        uint256[] declaredTotals;
        uint256[] leafTotals;
        uint256[] remainders;
    }

    struct Root {
        uint256 chainId;
        uint64 epochId;
        bytes32 merkleRoot;
        bytes32 snapshotHash;
        bytes32 calculationVersion;
        bytes32 rightsVersion;
        bytes32 eligibilityVersion;
        bytes32 assetTotalsHash;
        uint256 leafCount;
        uint256 scheduleId;
        uint64 reviewDeadline;
        uint64 proposedAt;
        uint64 fundedAt;
        uint64 confirmedAt;
        address proposer;
        Status status;
    }

    error ZeroAddress();
    error InvalidConfig();
    error InvalidRootId(uint256 expected);
    error InvalidRoot();
    error InvalidLines();
    error EpochNotClosed(uint64 epochId);
    error DuplicateEpoch(uint256 existingRootId);
    error UnknownRoot(uint256 rootId);
    error UnknownSchedule(uint256 scheduleId);
    error InvalidSchedule();
    error InvalidTranche();
    error NotProposed(uint256 rootId);
    error NotFunded(uint256 rootId);
    error NotVoidable(uint256 rootId);
    error NotAuthorizedToVoid();
    error ReviewPeriodOpen(uint64 reviewDeadline);
    error RootNotConfirmed(uint256 rootId);

    event ScheduleRegistered(uint256 indexed scheduleId, uint64[] delays);
    event DistributionProposed(
        uint256 indexed rootId, uint64 indexed epochId, bytes32 merkleRoot, uint256 leafCount, address proposer
    );
    event DistributionLine(
        uint256 indexed rootId, address indexed asset, uint256 declaredTotal, uint256 leafTotal, uint256 remainder
    );
    event DistributionFunded(uint256 indexed rootId, uint64 reviewDeadline);
    /// @notice What this root's rounding left in the reserve. Its own line, per asset, never folded into a total.
    event RemainderLeft(uint256 indexed rootId, address indexed asset, uint256 amount);
    event DistributionVoided(uint256 indexed rootId, address indexed by);
    event DistributionConfirmed(uint256 indexed rootId, uint64 confirmedAt);

    EpochManager public immutable EPOCHS;
    PartnerDistributionReserve public immutable RESERVE;
    PartnerDistributor public immutable DISTRIBUTOR;
    /// @notice How long a funded root stays open to review before it can be confirmed.
    uint256 public immutable REVIEW_PERIOD;

    uint256 public rootCount;
    uint256 public scheduleCount;

    mapping(uint256 rootId => Root) internal _roots;
    mapping(uint256 rootId => address[]) internal _rootAssets;
    mapping(uint256 rootId => mapping(address asset => Line)) internal _lines;
    mapping(uint256 scheduleId => uint64[]) internal _schedules;
    /// @notice The live root of an epoch; 0 when none, and a voided root frees its epoch again.
    mapping(uint64 epochId => uint256 rootId) public rootOfEpoch;

    constructor(address timelock, address guardian, EpochManager epochs, uint256 reviewPeriod) {
        if (timelock == address(0) || guardian == address(0) || address(epochs) == address(0)) revert ZeroAddress();
        if (reviewPeriod == 0) revert InvalidConfig();
        EPOCHS = epochs;
        REVIEW_PERIOD = reviewPeriod;
        RESERVE = new PartnerDistributionReserve(address(this));
        DISTRIBUTOR = new PartnerDistributor(this);
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
        uint64[] memory immediate = new uint64[](1);
        scheduleCount = 1;
        _schedules[1] = immediate;
        emit ScheduleRegistered(1, immediate);
    }

    // ============ schedules ============

    /// @notice Registers a vesting shape as delays in seconds from the confirmation. Nothing here is a percentage:
    /// the engine splits a beneficiary's amount into one leaf per tranche, so the chain never does that arithmetic.
    function registerSchedule(uint64[] calldata delays) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint256 id) {
        if (delays.length == 0) revert InvalidSchedule();
        for (uint256 i = 1; i < delays.length; i++) {
            if (delays[i] <= delays[i - 1]) revert InvalidSchedule();
        }
        id = ++scheduleCount;
        _schedules[id] = delays;
        emit ScheduleRegistered(id, delays);
    }

    function scheduleOf(uint256 scheduleId) external view returns (uint64[] memory) {
        if (scheduleId == 0 || scheduleId > scheduleCount) revert UnknownSchedule(scheduleId);
        return _schedules[scheduleId];
    }

    /// @notice When a tranche of a confirmed root may be claimed.
    function trancheUnlockTime(uint256 rootId, uint256 trancheId) external view returns (uint256) {
        Root memory root = _roots[rootId];
        if (root.status != Status.Confirmed) revert RootNotConfirmed(rootId);
        uint64[] memory delays = _schedules[root.scheduleId];
        if (trancheId >= delays.length) revert InvalidTranche();
        return uint256(root.confirmedAt) + delays[trancheId];
    }

    // ============ the life of a root ============

    /// @notice Records a period's distribution. No money moves and no budget is spent here.
    function propose(RootInput calldata input) external onlyRole(PUBLISHER_ROLE) returns (uint256 rootId) {
        rootId = rootCount + 1;
        if (input.expectedRootId != rootId) revert InvalidRootId(rootId);
        if (input.merkleRoot == bytes32(0) || input.leafCount == 0) revert InvalidRoot();
        if (input.snapshotHash == bytes32(0) || input.calculationVersion == bytes32(0)) revert InvalidRoot();
        if (input.scheduleId == 0 || input.scheduleId > scheduleCount) revert UnknownSchedule(input.scheduleId);
        if (input.epochId == 0 || input.epochId >= EPOCHS.currentEpoch()) revert EpochNotClosed(input.epochId);
        uint256 existing = rootOfEpoch[input.epochId];
        if (existing != 0) revert DuplicateEpoch(existing);
        _writeLines(rootId, input);
        rootCount = rootId;
        rootOfEpoch[input.epochId] = rootId;
        _roots[rootId] = Root({
            chainId: block.chainid,
            epochId: input.epochId,
            merkleRoot: input.merkleRoot,
            snapshotHash: input.snapshotHash,
            calculationVersion: input.calculationVersion,
            rightsVersion: input.rightsVersion,
            eligibilityVersion: input.eligibilityVersion,
            assetTotalsHash: keccak256(abi.encode(input.assets, input.leafTotals, input.remainders)),
            leafCount: input.leafCount,
            scheduleId: input.scheduleId,
            reviewDeadline: 0,
            proposedAt: uint64(block.timestamp),
            fundedAt: 0,
            confirmedAt: 0,
            proposer: msg.sender,
            status: Status.Proposed
        });
        emit DistributionProposed(rootId, input.epochId, input.merkleRoot, input.leafCount, msg.sender);
    }

    /// @notice Pays every asset's leaf total from the reserve into the distributor, and opens the review window.
    /// The remainder is not paid: it stays in the reserve and is named here, per asset.
    function fund(uint256 rootId) external onlyRole(PUBLISHER_ROLE) nonReentrant {
        Root storage root = _load(rootId);
        if (root.status != Status.Proposed) revert NotProposed(rootId);
        root.status = Status.Funded;
        root.fundedAt = uint64(block.timestamp);
        root.reviewDeadline = uint64(block.timestamp + REVIEW_PERIOD);
        address[] memory assets = _rootAssets[rootId];
        for (uint256 i = 0; i < assets.length; i++) {
            Line memory line = _lines[rootId][assets[i]];
            if (line.leafTotal > 0) {
                RESERVE.release(IERC20(assets[i]), address(DISTRIBUTOR), line.leafTotal);
                DISTRIBUTOR.fund(rootId, IERC20(assets[i]), line.leafTotal);
            }
            emit RemainderLeft(rootId, assets[i], line.remainder);
        }
        emit DistributionFunded(rootId, root.reviewDeadline);
    }

    /// @notice Drops a root that has not been confirmed. A funded one gives every wei back to the reserve first.
    function void(uint256 rootId) external nonReentrant {
        Root storage root = _load(rootId);
        if (root.status != Status.Proposed && root.status != Status.Funded) revert NotVoidable(rootId);
        if (
            !hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)
                && msg.sender != root.proposer
        ) {
            revert NotAuthorizedToVoid();
        }
        bool wasFunded = root.status == Status.Funded;
        root.status = Status.Voided;
        rootOfEpoch[root.epochId] = 0;
        if (wasFunded) {
            address[] memory assets = _rootAssets[rootId];
            for (uint256 i = 0; i < assets.length; i++) {
                DISTRIBUTOR.refund(rootId, IERC20(assets[i]), address(RESERVE));
            }
        }
        emit DistributionVoided(rootId, msg.sender);
    }

    /// @notice The multisig's decision, after the review window. From here the root is claimable and nothing,
    /// no role and no path, can take its assets back.
    function confirm(uint256 rootId) external onlyRole(CONFIRMER_ROLE) {
        Root storage root = _load(rootId);
        if (root.status != Status.Funded) revert NotFunded(rootId);
        if (block.timestamp < root.reviewDeadline) revert ReviewPeriodOpen(root.reviewDeadline);
        root.status = Status.Confirmed;
        root.confirmedAt = uint64(block.timestamp);
        emit DistributionConfirmed(rootId, root.confirmedAt);
    }

    // ============ views ============

    function rootOf(uint256 rootId) external view returns (Root memory) {
        Root memory root = _roots[rootId];
        if (root.status == Status.None) revert UnknownRoot(rootId);
        return root;
    }

    function assetsOf(uint256 rootId) external view returns (address[] memory) {
        return _rootAssets[rootId];
    }

    function lineOf(uint256 rootId, address asset) external view returns (Line memory) {
        return _lines[rootId][asset];
    }

    // ============ internals ============

    function _load(uint256 rootId) internal view returns (Root storage) {
        Root storage root = _roots[rootId];
        if (root.status == Status.None) revert UnknownRoot(rootId);
        return root;
    }

    /// @dev In its own frame: a root's asset lines are checked and written before anything else is recorded, so
    /// a root that does not add up never reaches storage at all.
    function _writeLines(uint256 rootId, RootInput calldata input) internal {
        uint256 count = input.assets.length;
        if (count == 0) revert InvalidLines();
        if (
            input.declaredTotals.length != count || input.leafTotals.length != count || input.remainders.length != count
        ) {
            revert InvalidLines();
        }
        for (uint256 i = 0; i < count; i++) {
            address asset = input.assets[i];
            if (asset == address(0)) revert InvalidLines();
            // One line per asset: a repeated asset would make the totals ambiguous.
            if (_lines[rootId][asset].declaredTotal != 0) revert InvalidLines();
            if (input.declaredTotals[i] == 0) revert InvalidLines();
            if (input.declaredTotals[i] != input.leafTotals[i] + input.remainders[i]) revert InvalidLines();
            _lines[rootId][asset] = Line({
                declaredTotal: input.declaredTotals[i], leafTotal: input.leafTotals[i], remainder: input.remainders[i]
            });
            _rootAssets[rootId].push(asset);
            emit DistributionLine(rootId, asset, input.declaredTotals[i], input.leafTotals[i], input.remainders[i]);
        }
    }
}
