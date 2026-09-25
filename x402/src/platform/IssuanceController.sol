// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {POTToken} from "./POTToken.sol";
import {NAVRegistry} from "./NAVRegistry.sol";
import {IReservations} from "./interfaces/IReservations.sol";
import {IEpochManager} from "./interfaces/IEpochManager.sol";

/// @title IssuanceController: the only way new `$POT` comes into existence.
/// @notice V0.4 page 29. A bond's assets arrive, a commitment is reserved and the position is created in one
/// transaction, or none of it happens. Three checks decide: backing per `$POT` after the commitment, the
/// effective supply cap, and the month's own allowance.
/// @dev Three things this contract will not do, each an absence rather than a restriction:
/// 1. **Lower `b_guard`.** There is no function that does. A guard that could be lowered to fit a deal is not
///    a guard, and the source says so in as many words.
/// 2. **Give a month its allowance back.** A month's committed total only ever rises. Minting against a
///    commitment moves supply from committed to minted and returns nothing; releasing a failed commitment
///    frees the token's capacity, because that supply genuinely no longer exists, but not the month's — the
///    month is a rate limit on decisions, not on outcomes.
/// 3. **Reach a commitment already made.** A pause stops `commit` and nothing else, and a stale NAV does the
///    same by refusing to produce a base. Somebody who already bought a bond is not a lever.
contract IssuanceController is AccessControl, ReentrancyGuard {
    bytes32 public constant BOND_ROLE = keccak256("BOND_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant SCALE = 1e18;
    /// @notice The source's floor on the price observation window. A parameter may be longer, never shorter.
    uint64 public constant MIN_OBSERVATION_WINDOW = 30 days;

    /// @notice D-K11's numbers. The source calls the discount and the vesting unverified proposals, so none
    /// of these has a default. **`b_guard` is deliberately not in here** — see `raiseGuard`.
    struct Limits {
        /// @notice The month's allowance, in basis points of that month's opening complete supply.
        uint16 monthlyCapBps;
        /// @notice `referencePrice >= referenceMultipleBps × b`. The source inherits 1.30 from V0.2.
        uint16 referenceMultipleBps;
        /// @notice The bond price floor as a multiple of backing. The source inherits 1.15 from V0.2.
        uint16 floorMultipleBps;
        /// @notice The most a bond may be discounted off the reference. The source proposes 2–8%.
        uint16 maxDiscountBps;
        /// @notice How long the price must have been observed. Never below `MIN_OBSERVATION_WINDOW`.
        uint64 minObservationWindow;
        /// @notice How old a confirmed NAV snapshot may be and still authorise an issuance.
        uint256 navMaxAge;
    }

    /// @notice What a bond brings and what it takes, as the source's identity states it.
    struct IssuanceInput {
        uint256 eligibleExternalAssetsIn;
        /// @notice New approved uses that have **not** already been taken off `A_availableBefore`.
        uint256 additionalApprovedExternalAssetsOut;
        uint256 newCommitments;
        address beneficiary;
        uint256 referencePrice;
        uint64 observationWindow;
        bytes32 evidenceHash;
    }

    struct Commitment {
        uint64 monthId;
        uint64 createdAt;
        address beneficiary;
        uint256 amount;
        uint256 minted;
        bool released;
        bytes32 evidenceHash;
    }

    error ZeroAddress();
    error InvalidConfig();
    error GuardNotSet();
    error BeforeCalendar();
    error GuardAlreadySet();
    error GuardNotHigher(uint256 proposed, uint256 current);
    error IssuingPaused();
    error NothingCommitted();
    error MissingEvidence();
    error NoSupply();
    error BackingBelowGuard(uint256 backingAfter, uint256 guard);
    error MonthlyCapExceeded(uint64 monthId, uint256 wouldBe, uint256 cap);
    error ObservationTooShort(uint64 window, uint64 required);
    error ReferenceTooLow(uint256 referencePrice, uint256 required);
    error DiscountTooDeep(uint16 discountBps, uint16 cap);
    error UnknownCommitment(uint256 id);
    error CommitmentReleased(uint256 id);
    error MoreThanCommitted(uint256 requested, uint256 left);
    error NotAuthorized(address caller);

    event LimitsSet(Limits limits);
    event GuardInitialised(uint256 guard);
    event GuardRaised(uint256 from, uint256 to);
    event IssuingPausedSet(bool paused, address indexed by);
    event MonthOpened(uint64 indexed monthId, uint256 openingCompleteSupply, uint256 cap);
    /// @dev `improved` is the disclosure the guard does not replace: a commitment can pass the floor and
    /// still lower backing per `$POT`, and V0.4 page 29 requires that to be said rather than implied.
    event Committed(
        uint256 indexed id,
        uint64 indexed monthId,
        address indexed beneficiary,
        uint256 amount,
        uint256 backingBefore,
        uint256 backingAfter,
        bool improved
    );
    event Minted(uint256 indexed id, address indexed to, uint256 amount, uint256 mintedOfCommitment);
    event CommitmentReleasedEvent(uint256 indexed id, uint256 amount, address indexed by);

    POTToken public immutable POT;
    NAVRegistry public immutable NAV;
    IReservations public immutable RESERVATIONS;
    /// @notice The calendar a month is taken from. A commitment is charged to the month the chain is in, never to
    /// one a caller names: with the month as an argument, every purchase could open a fresh month and its own
    /// allowance, and the monthly cap would limit nothing.
    IEpochManager public immutable EPOCHS;

    Limits public limits;
    /// @notice Backing per whole `$POT` that an issuance may never take the protocol below, at 1e18.
    uint256 public bGuard;
    bool public guardSet;
    bool public issuingPaused;

    uint256 public commitmentCount;
    mapping(uint256 id => Commitment) internal _commitments;
    /// @notice A month's opening complete supply, fixed the first time that month issues.
    mapping(uint64 monthId => uint256) public monthOpeningSupply;
    /// @notice What a month has committed. **Only ever rises.**
    mapping(uint64 monthId => uint256) public monthCommitted;

    constructor(address admin, POTToken pot, NAVRegistry nav, IReservations reservations, IEpochManager epochs) {
        if (
            admin == address(0) || address(pot) == address(0) || address(nav) == address(0)
                || address(reservations) == address(0) || address(epochs) == address(0)
        ) revert ZeroAddress();
        POT = pot;
        NAV = nav;
        RESERVATIONS = reservations;
        EPOCHS = epochs;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ============ configuration ============

    function setLimits(Limits calldata next) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (next.monthlyCapBps == 0 || next.monthlyCapBps > BPS) revert InvalidConfig();
        if (next.referenceMultipleBps <= BPS || next.floorMultipleBps <= BPS) revert InvalidConfig();
        if (next.maxDiscountBps >= BPS) revert InvalidConfig();
        if (next.minObservationWindow < MIN_OBSERVATION_WINDOW) revert InvalidConfig();
        if (next.navMaxAge == 0) revert InvalidConfig();
        limits = next;
        emit LimitsSet(next);
    }

    /// @notice Set once, after the genesis eligible assets have landed and the refund liabilities and locked
    /// uses have been dealt with — which is the moment the source names.
    function initialiseGuard(uint256 guard) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (guardSet) revert GuardAlreadySet();
        if (guard == 0) revert InvalidConfig();
        bGuard = guard;
        guardSet = true;
        emit GuardInitialised(guard);
    }

    /// @notice The guard can be raised and **there is no function that lowers it**. That absence is the
    /// guarantee: the source's rule that the guard must never be dropped to widen a raise is a missing
    /// selector here, not an instruction to an admin.
    function raiseGuard(uint256 next) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!guardSet) revert GuardNotSet();
        if (next <= bGuard) revert GuardNotHigher(next, bGuard);
        emit GuardRaised(bGuard, next);
        bGuard = next;
    }

    /// @notice Stops **new** commitments. It does not stop minting against one already made, or releasing one.
    function setIssuingPaused(bool value) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        issuingPaused = value;
        emit IssuingPausedSet(value, msg.sender);
    }

    // ============ what the checks are measured against ============

    /// @notice `A_availableBefore`: qualified net assets that nothing has spoken for. A stale or missing NAV
    /// **reverts** here, through `latestValid`, and this contract does not catch it — no current valuation,
    /// no new issuance. Historical commitments do not read this and are therefore untouched.
    function base() public view returns (uint256) {
        uint256 net = NAV.latestValid(limits.navMaxAge).netAssets;
        uint256 reserved = RESERVATIONS.reservedValue();
        return net > reserved ? net - reserved : 0;
    }

    function backing(uint256 assets, uint256 supply) public pure returns (uint256) {
        if (supply == 0) revert NoSupply();
        return (assets * SCALE) / supply;
    }

    function monthlyCap(uint64 monthId) public view returns (uint256) {
        return (monthOpeningSupply[monthId] * limits.monthlyCapBps) / BPS;
    }

    /// @notice `referencePrice >= referenceMultipleBps × b`. The source inherits 1.30 from V0.2.
    function referenceOk(uint256 referencePrice, uint256 b) public view returns (bool) {
        return referencePrice >= (b * limits.referenceMultipleBps) / BPS;
    }

    /// @notice `bondPrice = max(referencePrice × (1 − discount), floorMultiple × b)`.
    /// @dev The **larger** of the two, which is what stops a deep discount from selling `$POT` below what
    /// backs it. The multiples are inputs; only this shape is fixed.
    function bondFloor(uint256 referencePrice, uint16 discountBps, uint256 b) public view returns (uint256) {
        if (discountBps > limits.maxDiscountBps) revert DiscountTooDeep(discountBps, limits.maxDiscountBps);
        uint256 discounted = (referencePrice * (BPS - discountBps)) / BPS;
        uint256 floor = (b * limits.floorMultipleBps) / BPS;
        return discounted > floor ? discounted : floor;
    }

    // ============ the issuance ============

    /// @notice Reserves new supply against a bond. All of the source's checks, in one call or none of them.
    function commit(IssuanceInput calldata input) external onlyRole(BOND_ROLE) nonReentrant returns (uint256 id) {
        if (issuingPaused) revert IssuingPaused();
        uint64 monthId = EPOCHS.currentEpoch();
        if (monthId == 0) revert BeforeCalendar();
        if (!guardSet) revert GuardNotSet();
        if (input.newCommitments == 0) revert NothingCommitted();
        if (input.beneficiary == address(0)) revert ZeroAddress();
        if (input.evidenceHash == bytes32(0)) revert MissingEvidence();
        if (input.observationWindow < limits.minObservationWindow) {
            revert ObservationTooShort(input.observationWindow, limits.minObservationWindow);
        }

        (uint256 before, uint256 after_) = _backings(input);
        if (!referenceOk(input.referencePrice, before)) {
            revert ReferenceTooLow(input.referencePrice, (before * limits.referenceMultipleBps) / BPS);
        }
        if (after_ < bGuard) revert BackingBelowGuard(after_, bGuard);
        _chargeMonth(monthId, input.newCommitments);

        // The token raises `SupplyCapExceeded` itself if `S_after` would pass the effective maximum, so that
        // check lives in exactly one place rather than being restated here and drifting from it.
        POT.commit(input.newCommitments);

        id = ++commitmentCount;
        _commitments[id] = Commitment({
            monthId: monthId,
            createdAt: uint64(block.timestamp),
            beneficiary: input.beneficiary,
            amount: input.newCommitments,
            minted: 0,
            released: false,
            evidenceHash: input.evidenceHash
        });
        emit Committed(id, monthId, input.beneficiary, input.newCommitments, before, after_, after_ >= before);
    }

    /// @dev Its own frame: the identity has six terms and `commit` already carries the input struct.
    function _backings(IssuanceInput calldata input) internal view returns (uint256 before, uint256 after_) {
        uint256 availableBefore = base();
        uint256 supplyBefore = POT.completeSupply();
        before = backing(availableBefore, supplyBefore);
        uint256 assetsAfter = availableBefore + input.eligibleExternalAssetsIn;
        assetsAfter = assetsAfter > input.additionalApprovedExternalAssetsOut
            ? assetsAfter - input.additionalApprovedExternalAssetsOut
            : 0;
        after_ = backing(assetsAfter, supplyBefore + input.newCommitments);
    }

    /// @dev A month's opening supply is fixed the first time it issues, and its total only ever rises.
    function _chargeMonth(uint64 monthId, uint256 amount) internal {
        if (monthOpeningSupply[monthId] == 0) {
            uint256 opening = POT.completeSupply();
            monthOpeningSupply[monthId] = opening;
            emit MonthOpened(monthId, opening, (opening * limits.monthlyCapBps) / BPS);
        }
        uint256 wouldBe = monthCommitted[monthId] + amount;
        uint256 cap = monthlyCap(monthId);
        if (wouldBe > cap) revert MonthlyCapExceeded(monthId, wouldBe, cap);
        monthCommitted[monthId] = wouldBe;
    }

    /// @notice Mints part of a commitment as it vests. **Not stopped by a pause**, and it gives the month
    /// nothing back: the token moves the supply from committed to minted, so `completeSupply` does not change.
    function mintTo(uint256 id, address to, uint256 amount) external onlyRole(BOND_ROLE) nonReentrant {
        Commitment storage c = _commitments[id];
        if (c.amount == 0) revert UnknownCommitment(id);
        if (c.released) revert CommitmentReleased(id);
        if (to == address(0)) revert ZeroAddress();
        uint256 left = c.amount - c.minted;
        if (amount == 0 || amount > left) revert MoreThanCommitted(amount, left);
        c.minted += amount;
        POT.mint(to, amount);
        emit Minted(id, to, amount, c.minted);
    }

    /// @notice Gives back the unminted part of a commitment that will not be delivered. The **token's**
    /// capacity returns, because that supply genuinely never existed; the **month's** allowance does not.
    function releaseCommitment(uint256 id) external nonReentrant {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        Commitment storage c = _commitments[id];
        if (c.amount == 0) revert UnknownCommitment(id);
        if (c.released) revert CommitmentReleased(id);
        uint256 left = c.amount - c.minted;
        c.released = true;
        if (left != 0) POT.uncommit(left);
        emit CommitmentReleasedEvent(id, left, msg.sender);
    }

    function commitmentOf(uint256 id) external view returns (Commitment memory) {
        return _commitments[id];
    }
}
