// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title CapitalAllocationPolicy: what a period may spend buying `$POT`, decided before the period runs.
/// @notice V0.4 page 25 turns buybacks from an option into a policy: a budget formed **after** costs,
/// historical losses and the cash floor are satisfied, by a rule fixed for a period that has not started.
/// @dev Two things this contract refuses on purpose:
/// 1. **A policy for the current or a started period.** The whole point of "effective for a future period" is
///    that nobody sizes a buyback after seeing what the period did.
/// 2. **Accepting a budget.** `openPeriod` is given the period's figures and computes the budget from them,
///    so "after costs, losses and the cash floor" is arithmetic rather than an assurance.
contract CapitalAllocationPolicy is AccessControl {
    bytes32 public constant BUDGET_ROLE = keccak256("BUDGET_ROLE");
    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");
    uint256 public constant BPS = 10_000;

    /// @notice All of these are D-K6's numbers, and D-K6 is not decided. None has a default here.
    struct Policy {
        bool set;
        /// @notice The most this period may spend buying `$POT` for burn, restock or liquidity.
        uint256 buybackBudget;
        /// @notice The most it may spend buying `$POT` to deliver to partners. A separate purse.
        uint256 partnerBudget;
        /// @notice How much of what a period does not spend survives into the next one. Fixed before the
        /// period begins, so a pause cannot be followed by an argument about what happens to the budget.
        uint16 carryOverBps;
    }

    struct Period {
        bool open;
        bool closed;
        uint256 buybackBudget;
        uint256 partnerBudget;
        uint256 buybackSpent;
        uint256 partnerSpent;
        uint256 carriedIn;
        uint256 carriedOut;
        bytes32 evidenceHash;
    }

    /// @notice What a period's own books say before any buyback: the surplus it produced, the costs already
    /// approved against it, the historical loss still to make good, and the cash that must stay.
    struct PeriodInput {
        uint256 surplus;
        uint256 approvedCosts;
        uint256 lossToRecover;
        uint256 cashFloor;
        bytes32 evidenceHash;
    }

    error ZeroAddress();
    error InvalidConfig();
    error NotInFuture(uint64 periodId, uint64 current);
    error NoPolicy(uint64 periodId);
    error NotOpen(uint64 periodId);
    error PreviousPeriodOpen(uint64 periodId);
    error AlreadyClosed(uint64 periodId);
    error MissingEvidence();
    error OverBudget(uint256 requested, uint256 remaining);

    event PolicySet(uint64 indexed periodId, uint256 buybackBudget, uint256 partnerBudget, uint16 carryOverBps);
    event PeriodOpened(
        uint64 indexed periodId, uint256 available, uint256 buybackBudget, uint256 partnerBudget, uint256 carriedIn
    );
    event PeriodClosed(uint64 indexed periodId, uint256 unspent, uint256 carriedOut);
    event Drawn(uint64 indexed periodId, bool partner, uint256 amount);

    uint64 public currentPeriod;
    mapping(uint64 periodId => Policy) internal _policies;
    mapping(uint64 periodId => Period) internal _periods;
    /// @notice Carried forward from the last closed period, waiting for the next one to open.
    uint256 public carryPool;

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Fixes a period's rule **before** that period starts.
    function setPolicy(uint64 periodId, uint256 buybackBudget, uint256 partnerBudget, uint16 carryOverBps)
        external
        onlyRole(BUDGET_ROLE)
    {
        if (periodId <= currentPeriod) revert NotInFuture(periodId, currentPeriod);
        if (carryOverBps > BPS) revert InvalidConfig();
        // No "already open" check is needed or possible here: `currentPeriod` only moves forward and
        // `openPeriod` sets it to the period it opens, so a period past it has never been opened.
        _policies[periodId] = Policy(true, buybackBudget, partnerBudget, carryOverBps);
        emit PolicySet(periodId, buybackBudget, partnerBudget, carryOverBps);
    }

    /// @notice Opens a period and **computes** its budgets. A zero budget is a normal outcome.
    function openPeriod(uint64 periodId, PeriodInput calldata input) external onlyRole(BUDGET_ROLE) {
        Policy memory policy = _policies[periodId];
        if (!policy.set) revert NoPolicy(periodId);
        // Same reason as `setPolicy`: this refusal already covers every period that has ever been opened.
        if (periodId <= currentPeriod) revert NotInFuture(periodId, currentPeriod);
        // One period at a time. The carry a period leaves is what the next one starts with; with two open, the later
        // close would overwrite the earlier one's carry, and the reservations would count only one of their budgets.
        if (currentPeriod != 0 && !_periods[currentPeriod].closed) revert PreviousPeriodOpen(currentPeriod);
        Period storage period = _periods[periodId];
        if (input.evidenceHash == bytes32(0)) revert MissingEvidence();

        // The source forms a buyback budget only after costs, historical losses and the cash floor are
        // satisfied. Every one of them comes off here, before anything is available.
        uint256 spoken = input.approvedCosts + input.lossToRecover + input.cashFloor;
        uint256 available = input.surplus > spoken ? input.surplus - spoken : 0;
        available += carryPool;

        uint256 buyback = policy.buybackBudget < available ? policy.buybackBudget : available;
        uint256 left = available - buyback;
        uint256 partner = policy.partnerBudget < left ? policy.partnerBudget : left;

        period.open = true;
        period.buybackBudget = buyback;
        period.partnerBudget = partner;
        period.carriedIn = carryPool;
        period.evidenceHash = input.evidenceHash;
        carryPool = 0;
        currentPeriod = periodId;
        emit PeriodOpened(periodId, available, buyback, partner, period.carriedIn);
    }

    /// @notice Called by the executor as it spends. Nothing else may move these numbers.
    function draw(uint64 periodId, bool partner, uint256 amount) external onlyRole(EXECUTOR_ROLE) {
        Period storage period = _periods[periodId];
        if (!period.open || period.closed) revert NotOpen(periodId);
        uint256 remaining =
            partner ? period.partnerBudget - period.partnerSpent : period.buybackBudget - period.buybackSpent;
        if (amount > remaining) revert OverBudget(amount, remaining);
        if (partner) period.partnerSpent += amount;
        else period.buybackSpent += amount;
        emit Drawn(periodId, partner, amount);
    }

    /// @notice Closes a period. What it did not spend survives at the rate fixed before it began — so a pause
    /// costs nothing, and the rule that decides its fate was written down before there was a pause to argue
    /// about.
    function closePeriod(uint64 periodId) external onlyRole(BUDGET_ROLE) {
        Period storage period = _periods[periodId];
        // `closed` first: closing clears `open`, so checking `open` first would make `AlreadyClosed`
        // unreachable and report a second close as if the period had never been opened.
        if (period.closed) revert AlreadyClosed(periodId);
        if (!period.open) revert NotOpen(periodId);
        uint256 unspent = (period.buybackBudget - period.buybackSpent) + (period.partnerBudget - period.partnerSpent);
        uint256 carried = (unspent * _policies[periodId].carryOverBps) / BPS;
        period.closed = true;
        period.open = false;
        period.carriedOut = carried;
        carryPool = carried;
        emit PeriodClosed(periodId, unspent, carried);
    }

    function remaining(uint64 periodId, bool partner) external view returns (uint256) {
        Period storage period = _periods[periodId];
        if (!period.open || period.closed) return 0;
        return partner ? period.partnerBudget - period.partnerSpent : period.buybackBudget - period.buybackSpent;
    }

    function policyOf(uint64 periodId) external view returns (Policy memory) {
        return _policies[periodId];
    }

    function periodOf(uint64 periodId) external view returns (Period memory) {
        return _periods[periodId];
    }
}
