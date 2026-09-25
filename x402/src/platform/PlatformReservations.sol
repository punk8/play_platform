// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IReservations} from "./interfaces/IReservations.sol";
import {NAVRegistry} from "./NAVRegistry.sol";
import {CapitalAllocationController} from "./CapitalAllocationController.sol";
import {CapitalAllocationPolicy} from "./CapitalAllocationPolicy.sol";

/// @title PlatformReservations: the part of the valued net assets that is already spoken for.
/// @notice V0.4 measures the strategy quota (page 23) and the issuance backing (page 29) against qualified net
/// assets that nothing has reserved, recomputed at the moment of each operation. The NAV is a confirmed snapshot of
/// past blocks; this contract supplies, live, what that snapshot cannot know:
///
///   reservedValue = earmarked + outflowSinceValuation
///   earmarked     = the open period's undrawn buyback budget + its undrawn partner budget + the carry pool
///   outflow…      = settlement-asset cash committed out of the treasury after the snapshot's last block
///
/// Everything is in the settlement asset's own units, which is the unit NAV net assets must be stated in (the
/// strategy quota compares the two directly). Nothing here holds or moves funds, and there is no admin.
/// @dev Conservative by construction, never generous. Cash committed to the buyback executor counts as an outflow
/// the moment it leaves the treasury and still counts as earmarked until the executor draws against the period, so
/// in that window it is counted twice; the base is understated, never overstated. Outflows of assets other than the
/// settlement asset are left to the NAV's own freshness limit (`navMaxAge` on each consumer), and so are inflows,
/// which would only have raised the base.
contract PlatformReservations is IReservations {
    error ZeroAddress();

    NAVRegistry public immutable NAV;
    CapitalAllocationController public immutable CONTROLLER;
    CapitalAllocationPolicy public immutable POLICY;
    IERC20 public immutable ASSET;

    constructor(NAVRegistry nav, CapitalAllocationController controller, CapitalAllocationPolicy policy, IERC20 asset) {
        if (
            address(nav) == address(0) || address(controller) == address(0) || address(policy) == address(0)
                || address(asset) == address(0)
        ) revert ZeroAddress();
        NAV = nav;
        CONTROLLER = controller;
        POLICY = policy;
        ASSET = asset;
    }

    function reservedValue() external view returns (uint256) {
        return earmarked() + outflowSinceValuation();
    }

    /// @notice Budgets a period has formed and not yet spent, plus what a closed period carried forward. These are
    /// still in the treasury and still in the NAV, but they are no longer free.
    function earmarked() public view returns (uint256) {
        uint64 period = POLICY.currentPeriod();
        return POLICY.remaining(period, false) + POLICY.remaining(period, true) + POLICY.carryPool();
    }

    /// @notice Settlement-asset cash that left the treasury after the last block of the latest confirmed snapshot.
    /// With no confirmed snapshot every consumer refuses anyway (`latestValid` reverts); the figure is then simply
    /// everything that ever left.
    function outflowSinceValuation() public view returns (uint256) {
        uint256 total = CONTROLLER.committedCash(ASSET);
        uint256 id = NAV.latestConfirmed();
        if (id == 0) return total;
        return total - CONTROLLER.committedCashAt(ASSET, NAV.snapshotOf(id).toBlock);
    }
}
