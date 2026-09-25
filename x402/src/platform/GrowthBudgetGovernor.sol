// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GrantEscrow} from "./GrantEscrow.sol";
import {HouseRegistry} from "./HouseRegistry.sol";
import {SeatController} from "./SeatController.sol";
import {SeatPowerController} from "./SeatPowerController.sol";

/// @title GrowthBudgetGovernor: the Houses decide which projects the growth budget supports.
/// @notice A round freezes the projects, the budget and the weights, takes votes for a window, and is then
/// settled by arithmetic anybody can run. A project's award is paid milestone by milestone.
/// @dev The weights are a **closed and settled** epoch's seat power, so they cannot be bought during the round
/// and cannot still be moving while it runs. Every governance parameter — the quorum, the project cap, the
/// window, the milestones, who is related to whom — is frozen per round by the Timelock; there is no default in
/// this code for anyone to inherit by accident (P3-GROWTH-BUDGET-CONTRACT sections 0–1).
contract GrowthBudgetGovernor is AccessControl, ReentrancyGuard {
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant BPS = 10_000;

    enum Status {
        None,
        Voting,
        Decided,
        Failed,
        Voided
    }

    struct ProjectInput {
        address recipient;
        /// @dev Shares of this project's award, in bps, summing to 10,000. One entry per milestone.
        uint16[] milestoneBps;
        /// @dev Houses declared related to this project; none of them may vote for it.
        uint256[] relatedHouses;
    }

    struct RoundInput {
        uint256 expectedRoundId;
        IERC20 asset;
        uint256 budget;
        uint64 weightEpochId;
        uint64 votingStart;
        uint64 votingEnd;
        uint16 quorumBps;
        uint16 projectCapBps;
        bytes32 termsHash;
        ProjectInput[] projects;
    }

    struct Round {
        IERC20 asset;
        uint256 budget;
        uint64 weightEpochId;
        uint256 totalWeight;
        uint64 votingStart;
        uint64 votingEnd;
        uint16 quorumBps;
        uint16 projectCapBps;
        bytes32 termsHash;
        uint256 projectCount;
        uint256 votesCast;
        uint256 awarded;
        uint256 retained;
        uint64 decidedAt;
        Status status;
    }

    struct Project {
        address recipient;
        uint256 votes;
        uint256 award;
        uint256 released;
        bool cancelled;
    }

    error ZeroAddress();
    error InvalidRoundId(uint256 expected);
    error InvalidConfig();
    error InvalidProjects();
    error InvalidMilestones();
    error EpochNotSettled(uint64 epochId);
    error BudgetNotHeld(uint256 needed, uint256 held);
    error UnknownRound(uint256 roundId);
    error UnknownProject(uint256 roundId, uint256 projectId);
    error NotVoting(uint256 roundId);
    error VotingClosed(uint64 votingEnd);
    error VotingOpen(uint64 votingEnd);
    error NotHouseOwner(uint256 houseId, address caller);
    error NotAuthorizedToVoid();
    error NoWeight(uint256 houseId);
    error OverWeight(uint256 cast, uint256 available);
    error RelatedParty(uint256 projectId, uint256 houseId);
    error NotDecided(uint256 roundId);
    error MilestoneAlreadyConfirmed(uint256 projectId, uint256 milestoneIndex);
    error UnknownMilestone(uint256 projectId, uint256 milestoneIndex);
    error GrantCancelled(uint256 projectId);
    error NothingToCancel(uint256 projectId);

    event RoundOpened(
        uint256 indexed roundId, address indexed asset, uint256 budget, uint64 weightEpochId, bytes32 termsHash
    );
    event ProjectListed(uint256 indexed roundId, uint256 indexed projectId, address recipient, uint256 milestones);
    event VoteCast(uint256 indexed roundId, uint256 indexed houseId, uint256 weightCast);
    event RoundVoided(uint256 indexed roundId, address indexed by);
    event RoundDecided(uint256 indexed roundId, uint256 votesCast, uint256 awarded, uint256 retained);
    event RoundFailed(uint256 indexed roundId, uint256 votesCast, uint256 quorumNeeded);
    /// @notice What the cap and the floors left behind. Its own line, never handed to the other projects.
    event BudgetRetained(uint256 indexed roundId, address indexed asset, uint256 amount);
    event MilestoneConfirmed(
        uint256 indexed roundId, uint256 indexed projectId, uint256 milestoneIndex, uint256 amount
    );
    event GrantStopped(uint256 indexed roundId, uint256 indexed projectId, uint256 returned);

    HouseRegistry public immutable REGISTRY;
    SeatController public immutable SEATS;
    SeatPowerController public immutable POWER;
    GrantEscrow public immutable ESCROW;

    uint256 public roundCount;

    mapping(uint256 roundId => Round) internal _rounds;
    mapping(uint256 roundId => mapping(uint256 projectId => Project)) internal _projects;
    mapping(uint256 roundId => mapping(uint256 projectId => uint16[])) internal _milestones;
    mapping(uint256 roundId => mapping(uint256 projectId => mapping(uint256 index => bool))) public milestoneConfirmed;
    mapping(uint256 roundId => mapping(uint256 projectId => mapping(uint256 houseId => bool))) public relatedHouse;
    /// @notice What a House has cast in a round, in total and per project, so a later vote can replace it.
    mapping(uint256 roundId => mapping(uint256 houseId => uint256)) public weightCast;
    mapping(uint256 roundId => mapping(uint256 houseId => mapping(uint256 projectId => uint256))) internal _voted;

    constructor(
        address timelock,
        address guardian,
        HouseRegistry registry,
        SeatController seats,
        SeatPowerController power
    ) {
        if (
            timelock == address(0) || guardian == address(0) || address(registry) == address(0)
                || address(seats) == address(0) || address(power) == address(0)
        ) revert ZeroAddress();
        REGISTRY = registry;
        SEATS = seats;
        POWER = power;
        ESCROW = new GrantEscrow(address(this));
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    // ============ opening a round ============

    /// @notice Freezes a round: its projects, its budget, its weights and every governance figure it runs by.
    function openRound(RoundInput calldata input) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint256 roundId) {
        roundId = roundCount + 1;
        if (input.expectedRoundId != roundId) revert InvalidRoundId(roundId);
        if (address(input.asset) == address(0) || input.budget == 0) revert InvalidConfig();
        if (input.termsHash == bytes32(0)) revert InvalidConfig();
        if (input.votingStart < block.timestamp || input.votingEnd <= input.votingStart) revert InvalidConfig();
        if (input.quorumBps == 0 || input.quorumBps > BPS) revert InvalidConfig();
        if (input.projectCapBps == 0 || input.projectCapBps > BPS) revert InvalidConfig();
        if (input.projects.length == 0) revert InvalidProjects();
        // The weights must be finished, not merely in the past: an epoch's stored power keeps growing until
        // every position has been accrued past its end.
        if (!POWER.isEpochSettled(input.weightEpochId, SEATS.positionCount())) {
            revert EpochNotSettled(input.weightEpochId);
        }
        uint256 totalWeight = POWER.epochPower(input.weightEpochId);
        if (totalWeight == 0) revert EpochNotSettled(input.weightEpochId);
        // The budget must already be here, unspoken for: a round never promises what the escrow does not hold.
        uint256 free = ESCROW.unallocated(input.asset);
        if (free < input.budget) revert BudgetNotHeld(input.budget, free);

        roundCount = roundId;
        _rounds[roundId] = Round({
            asset: input.asset,
            budget: input.budget,
            weightEpochId: input.weightEpochId,
            totalWeight: totalWeight,
            votingStart: input.votingStart,
            votingEnd: input.votingEnd,
            quorumBps: input.quorumBps,
            projectCapBps: input.projectCapBps,
            termsHash: input.termsHash,
            projectCount: input.projects.length,
            votesCast: 0,
            awarded: 0,
            retained: 0,
            decidedAt: 0,
            status: Status.Voting
        });
        _writeProjects(roundId, input);
        emit RoundOpened(roundId, address(input.asset), input.budget, input.weightEpochId, input.termsHash);
    }

    // ============ voting ============

    /// @notice Casts a House's weight across projects. A later call replaces the earlier one entirely, so a
    /// House can change its mind until the window closes.
    function vote(uint256 roundId, uint256 houseId, uint256[] calldata projectIds, uint256[] calldata weights)
        external
        nonReentrant
    {
        Round storage round = _load(roundId);
        if (round.status != Status.Voting) revert NotVoting(roundId);
        if (block.timestamp < round.votingStart || block.timestamp >= round.votingEnd) {
            revert VotingClosed(round.votingEnd);
        }
        if (projectIds.length != weights.length || projectIds.length == 0) revert InvalidProjects();
        if (REGISTRY.houseOf(houseId).owner != msg.sender) revert NotHouseOwner(houseId, msg.sender);
        uint256 available = POWER.houseEpochPower(houseId, round.weightEpochId);
        if (available == 0) revert NoWeight(houseId);

        _clearVote(roundId, houseId, round);
        uint256 total;
        for (uint256 i = 0; i < projectIds.length; i++) {
            uint256 projectId = projectIds[i];
            if (projectId == 0 || projectId > round.projectCount) revert UnknownProject(roundId, projectId);
            if (relatedHouse[roundId][projectId][houseId]) revert RelatedParty(projectId, houseId);
            uint256 weight = weights[i];
            if (weight == 0) continue;
            // One entry per project: a repeated project would make "replace my vote" ambiguous.
            if (_voted[roundId][houseId][projectId] != 0) revert InvalidProjects();
            _voted[roundId][houseId][projectId] = weight;
            _projects[roundId][projectId].votes += weight;
            total += weight;
        }
        if (total == 0 || total > available) revert OverWeight(total, available);
        weightCast[roundId][houseId] = total;
        round.votesCast += total;
        emit VoteCast(roundId, houseId, total);
    }

    // ============ deciding ============

    /// @notice Drops a round before it is decided; the whole budget stays unallocated.
    function void(uint256 roundId) external {
        Round storage round = _load(roundId);
        if (round.status != Status.Voting) revert NotVoting(roundId);
        if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
            revert NotAuthorizedToVoid();
        }
        round.status = Status.Voided;
        emit RoundVoided(roundId, msg.sender);
    }

    /// @notice Settles the round. Anyone may call it: the outcome is arithmetic on votes already cast, so it
    /// cannot be withheld by whoever dislikes the result.
    function finalise(uint256 roundId) external nonReentrant {
        Round storage round = _load(roundId);
        if (round.status != Status.Voting) revert NotVoting(roundId);
        if (block.timestamp < round.votingEnd) revert VotingOpen(round.votingEnd);
        uint256 needed = (round.totalWeight * round.quorumBps) / BPS;
        if (round.votesCast < needed) {
            round.status = Status.Failed;
            round.retained = round.budget;
            emit RoundFailed(roundId, round.votesCast, needed);
            emit BudgetRetained(roundId, address(round.asset), round.budget);
            return;
        }
        uint256 cap = (round.budget * round.projectCapBps) / BPS;
        uint256 awarded;
        for (uint256 id = 1; id <= round.projectCount; id++) {
            Project storage project = _projects[roundId][id];
            if (project.votes == 0) continue;
            uint256 share = (round.budget * project.votes) / round.votesCast;
            uint256 award = share > cap ? cap : share;
            if (award == 0) continue;
            project.award = award;
            awarded += award;
            ESCROW.allocate(roundId, id, round.asset, award);
        }
        round.awarded = awarded;
        round.retained = round.budget - awarded;
        round.decidedAt = uint64(block.timestamp);
        round.status = Status.Decided;
        emit RoundDecided(roundId, round.votesCast, awarded, round.retained);
        emit BudgetRetained(roundId, address(round.asset), round.retained);
    }

    // ============ paying ============

    /// @notice Releases one milestone of one project's award to the recipient the round named.
    function confirmMilestone(uint256 roundId, uint256 projectId, uint256 milestoneIndex)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        Round storage round = _load(roundId);
        if (round.status != Status.Decided) revert NotDecided(roundId);
        Project storage project = _project(roundId, projectId);
        if (project.cancelled) revert GrantCancelled(projectId);
        uint16[] memory shares = _milestones[roundId][projectId];
        if (milestoneIndex >= shares.length) revert UnknownMilestone(projectId, milestoneIndex);
        if (milestoneConfirmed[roundId][projectId][milestoneIndex]) {
            revert MilestoneAlreadyConfirmed(projectId, milestoneIndex);
        }
        milestoneConfirmed[roundId][projectId][milestoneIndex] = true;
        // The last milestone takes the rounding, so the milestones add up to the award exactly.
        uint256 amount = milestoneIndex == shares.length - 1
            ? project.award - project.released
            : (project.award * shares[milestoneIndex]) / BPS;
        project.released += amount;
        ESCROW.release(roundId, projectId, round.asset, project.recipient, amount);
        emit MilestoneConfirmed(roundId, projectId, milestoneIndex, amount);
    }

    /// @notice Stops a grant that is not being delivered: what has not been released goes back to the
    /// unallocated pool. What was already released is gone and stays gone.
    function cancelGrant(uint256 roundId, uint256 projectId) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        Round storage round = _load(roundId);
        if (round.status != Status.Decided) revert NotDecided(roundId);
        Project storage project = _project(roundId, projectId);
        if (project.cancelled) revert GrantCancelled(projectId);
        uint256 left = project.award - project.released;
        if (left == 0) revert NothingToCancel(projectId);
        project.cancelled = true;
        ESCROW.cancel(roundId, projectId, round.asset, left);
        emit GrantStopped(roundId, projectId, left);
    }

    /// @notice Sends unallocated budget back where it came from; only what no round has promised.
    function returnUnallocated(IERC20 asset, address to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        ESCROW.returnUnallocated(asset, to, amount);
    }

    // ============ views ============

    function roundOf(uint256 roundId) external view returns (Round memory) {
        Round memory round = _rounds[roundId];
        if (round.status == Status.None) revert UnknownRound(roundId);
        return round;
    }

    function projectOf(uint256 roundId, uint256 projectId) external view returns (Project memory) {
        return _projects[roundId][projectId];
    }

    function milestonesOf(uint256 roundId, uint256 projectId) external view returns (uint16[] memory) {
        return _milestones[roundId][projectId];
    }

    function votedFor(uint256 roundId, uint256 houseId, uint256 projectId) external view returns (uint256) {
        return _voted[roundId][houseId][projectId];
    }

    // ============ internals ============

    function _load(uint256 roundId) internal view returns (Round storage) {
        Round storage round = _rounds[roundId];
        if (round.status == Status.None) revert UnknownRound(roundId);
        return round;
    }

    function _project(uint256 roundId, uint256 projectId) internal view returns (Project storage) {
        if (projectId == 0 || projectId > _rounds[roundId].projectCount) revert UnknownProject(roundId, projectId);
        return _projects[roundId][projectId];
    }

    /// @dev Its own frame: a project's recipient, milestones and related Houses are all checked before anything
    /// about the round is usable.
    function _writeProjects(uint256 roundId, RoundInput calldata input) internal {
        for (uint256 i = 0; i < input.projects.length; i++) {
            ProjectInput calldata project = input.projects[i];
            if (project.recipient == address(0)) revert InvalidProjects();
            uint256 total;
            for (uint256 m = 0; m < project.milestoneBps.length; m++) {
                total += project.milestoneBps[m];
            }
            if (project.milestoneBps.length == 0 || total != BPS) revert InvalidMilestones();
            uint256 projectId = i + 1;
            _projects[roundId][projectId].recipient = project.recipient;
            _milestones[roundId][projectId] = project.milestoneBps;
            for (uint256 h = 0; h < project.relatedHouses.length; h++) {
                relatedHouse[roundId][projectId][project.relatedHouses[h]] = true;
            }
            emit ProjectListed(roundId, projectId, project.recipient, project.milestoneBps.length);
        }
    }

    /// @dev Takes a House's earlier vote back out of the tallies, so the new one replaces it entirely.
    function _clearVote(uint256 roundId, uint256 houseId, Round storage round) internal {
        uint256 previous = weightCast[roundId][houseId];
        if (previous == 0) return;
        for (uint256 id = 1; id <= round.projectCount; id++) {
            uint256 was = _voted[roundId][houseId][id];
            if (was == 0) continue;
            _voted[roundId][houseId][id] = 0;
            _projects[roundId][id].votes -= was;
        }
        round.votesCast -= previous;
        weightCast[roundId][houseId] = 0;
    }
}
