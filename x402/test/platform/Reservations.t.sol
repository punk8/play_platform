// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {TreasuryVault} from "../../src/platform/TreasuryVault.sol";
import {CapitalAllocationController} from "../../src/platform/CapitalAllocationController.sol";
import {CapitalAllocationPolicy} from "../../src/platform/CapitalAllocationPolicy.sol";
import {NAVRegistry} from "../../src/platform/NAVRegistry.sol";
import {PlatformReservations} from "../../src/platform/PlatformReservations.sol";
import {StrategyManager} from "../../src/platform/StrategyManager.sol";
import {MockPOTSupply} from "./mocks/MockPOTSupply.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockArbSys} from "./mocks/MockArbSys.sol";

/// @dev PlatformReservations: the valued net assets that are already spoken for. V0.4 pages 23 and 29 measure the
/// strategy quota and the issuance backing against net assets nothing has reserved, recomputed at each operation.
contract ReservationsTest is Test {
    uint256 constant T0 = 1_800_000_000;
    uint256 constant CHALLENGE = 600;

    address internal timelock = address(0x71E1);
    address internal guardian = address(0x6047);
    address internal allocator = address(0xA110);
    address internal budgeter = address(0xB0D6);
    address internal executor = address(0xE8EC);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal grantee = address(0x6A47);

    MockERC20 internal u;
    MockERC20 internal other;
    TreasuryVault internal vault;
    CapitalAllocationController internal cac;
    CapitalAllocationPolicy internal policy;
    NAVRegistry internal nav;
    PlatformReservations internal reservations;

    function setUp() public {
        vm.warp(T0);
        vm.roll(100);
        u = new MockERC20("Unit", "U", 6);
        other = new MockERC20("Other", "O", 18);
        vault = new TreasuryVault(timelock);
        cac = new CapitalAllocationController(
            timelock, new MockPOTSupply(10_000_000e18), new EpochManager(T0, 30 days, 3), vault, 200
        );
        policy = new CapitalAllocationPolicy(timelock);
        nav = new NAVRegistry(timelock, guardian, CHALLENGE);
        reservations = new PlatformReservations(nav, cac, policy, IERC20(address(u)));
        vm.startPrank(timelock);
        vault.grantRole(vault.ALLOCATOR_ROLE(), address(cac));
        cac.grantRole(cac.ALLOCATOR_ROLE(), allocator);
        cac.grantRole(cac.BUDGET_ROLE(), budgeter);
        policy.grantRole(policy.BUDGET_ROLE(), budgeter);
        policy.grantRole(policy.EXECUTOR_ROLE(), executor);
        nav.grantRole(nav.PUBLISHER_ROLE(), publisher);
        nav.grantRole(nav.CONFIRMER_ROLE(), confirmer);
        vm.stopPrank();
        u.mint(address(vault), 1_000_000e6);
        other.mint(address(vault), 1_000_000e18);
        vm.startPrank(budgeter);
        cac.setBackedAvailableBudget(IERC20(address(u)), 1_000_000e6);
        cac.setBackedAvailableBudget(IERC20(address(other)), 1_000_000e18);
        vm.stopPrank();
    }

    function deploy(NAVRegistry n, CapitalAllocationController c, CapitalAllocationPolicy p, IERC20 a)
        external
        returns (PlatformReservations)
    {
        return new PlatformReservations(n, c, p, a);
    }

    function _commit(IERC20 asset, uint256 amount) internal {
        uint64 current = cac.ledgerVersion(); // read first: a prank is spent on the next call, arguments included
        vm.prank(allocator);
        cac.commitCash(asset, keccak256("grant"), grantee, amount, current);
    }

    function _confirmNav(uint256 id, uint64 toBlock) internal {
        vm.prank(publisher);
        nav.propose(
            NAVRegistry.SnapshotInput({
                expectedId: id,
                epochId: uint64(id),
                fromBlock: toBlock - 10,
                toBlock: toBlock,
                externalAssets: 1_000_000e6,
                externalLiabilities: 0,
                completeSupply: 8_000_000e18,
                inputsHash: keccak256(abi.encode("evidence", id)),
                algorithmVersion: keccak256("nav-full-v1")
            })
        );
        vm.warp(block.timestamp + CHALLENGE);
        vm.prank(confirmer);
        nav.confirm(id);
    }

    function _open(uint64 id, uint256 surplus, uint256 buyback, uint256 partner, uint16 carryBps) internal {
        vm.startPrank(budgeter);
        policy.setPolicy(id, buyback, partner, carryBps);
        policy.openPeriod(
            id, CapitalAllocationPolicy.PeriodInput(surplus, 0, 0, 0, keccak256(abi.encode("period", id)))
        );
        vm.stopPrank();
    }

    // ============ RS01 ============

    function test_RS01_NothingIsOptionalAndNothingIsAdministered() public {
        vm.expectRevert(PlatformReservations.ZeroAddress.selector);
        this.deploy(NAVRegistry(address(0)), cac, policy, IERC20(address(u)));
        vm.expectRevert(PlatformReservations.ZeroAddress.selector);
        this.deploy(nav, CapitalAllocationController(address(0)), policy, IERC20(address(u)));
        vm.expectRevert(PlatformReservations.ZeroAddress.selector);
        this.deploy(nav, cac, CapitalAllocationPolicy(address(0)), IERC20(address(u)));
        vm.expectRevert(PlatformReservations.ZeroAddress.selector);
        this.deploy(nav, cac, policy, IERC20(address(0)));
        assertEq(address(reservations.NAV()), address(nav));
        assertEq(address(reservations.CONTROLLER()), address(cac));
        assertEq(address(reservations.POLICY()), address(policy));
        assertEq(address(reservations.ASSET()), address(u));
        assertEq(reservations.reservedValue(), 0, "nothing reserved, nothing spent");
    }

    // ============ RS02: the controller keeps the history the snapshot needs ============

    function test_RS02_CommittedCashIsRecordedByBlock() public {
        _commit(IERC20(address(u)), 10e6);
        vm.roll(200);
        _commit(IERC20(address(u)), 5e6);
        _commit(IERC20(address(u)), 1e6); // a second commitment in the same block updates that block's figure
        vm.roll(400);
        _commit(IERC20(address(u)), 7e6);
        assertEq(cac.committedCashAt(IERC20(address(u)), 99), 0, "before the first commitment");
        assertEq(cac.committedCashAt(IERC20(address(u)), 100), 10e6, "at the end of the block it happened in");
        assertEq(cac.committedCashAt(IERC20(address(u)), 199), 10e6);
        assertEq(cac.committedCashAt(IERC20(address(u)), 200), 16e6);
        assertEq(cac.committedCashAt(IERC20(address(u)), 399), 16e6);
        assertEq(cac.committedCashAt(IERC20(address(u)), 400), 23e6);
        assertEq(cac.committedCashAt(IERC20(address(u)), 10_000), cac.committedCash(IERC20(address(u))));
        assertEq(cac.committedCashAt(IERC20(address(other)), 400), 0, "per asset");
    }

    // ============ RS03: what left after the valuation is reserved; what left before is inside it ============

    function test_RS03_OnlyCashThatLeftAfterTheSnapshotIsReserved() public {
        _commit(IERC20(address(u)), 10e6);
        assertEq(reservations.outflowSinceValuation(), 10e6, "with no valuation, everything that left counts");
        vm.roll(200);
        _commit(IERC20(address(u)), 5e6);
        vm.roll(300);
        _confirmNav(1, 250); // the snapshot saw the treasury after both commitments
        assertEq(reservations.outflowSinceValuation(), 0, "both are inside the valuation");
        _commit(IERC20(address(u)), 7e6);
        assertEq(reservations.outflowSinceValuation(), 7e6, "this one left after it");
        assertEq(reservations.reservedValue(), 7e6);
        // Another asset leaving is left to the NAV's freshness limit, not counted in settlement-asset units.
        _commit(IERC20(address(other)), 1e18);
        assertEq(reservations.reservedValue(), 7e6);
        // A newer snapshot takes in what the older one could not see.
        vm.roll(400);
        _confirmNav(2, 399);
        assertEq(reservations.outflowSinceValuation(), 0);
    }

    function test_RS04_ASnapshotEndingInTheBlockOfACommitmentAlreadyIncludesIt() public {
        vm.roll(300);
        _commit(IERC20(address(u)), 4e6);
        vm.roll(301);
        _confirmNav(1, 300);
        assertEq(reservations.outflowSinceValuation(), 0, "the state at the end of block 300 is after the commitment");
    }

    // ============ RS04b: on an Arbitrum chain, whose `block.number` is the parent chain's ============

    /// @dev Robinhood Chain reports the parent chain's block number as `block.number` (11.8 M on testnet while its own
    /// head is 123 M; 26.0 M on mainnet at 70.6 M). A snapshot's range and the committed-cash history both use the
    /// chain's own number. With `block.number` the registry refused every real range, and the history, keyed by the
    /// parent's small numbers, answered today's figure for every snapshot block, so no cash that left after a
    /// valuation was ever counted as spoken for. Both halves fail on the code before the fix.
    function test_RS04b_OnAnArbitrumChainTheChainsOwnBlockNumbersAreUsed() public {
        vm.etch(address(0x64), type(MockArbSys).runtimeCode);
        MockArbSys arbSys = MockArbSys(address(0x64));
        assertEq(block.number, 100, "what the EVM reports: the parent chain's number");
        arbSys.set(5_000_000);
        _commit(IERC20(address(u)), 10e6);
        arbSys.set(5_000_050);
        _confirmNav(1, 5_000_010); // the chain's own blocks, ending after that commitment
        assertEq(reservations.outflowSinceValuation(), 0, "the commitment is inside the valuation");
        arbSys.set(5_000_100);
        _commit(IERC20(address(u)), 7e6);
        assertEq(
            cac.committedCashAt(IERC20(address(u)), 5_000_099), 10e6, "the history is keyed by the chain's own number"
        );
        assertEq(reservations.outflowSinceValuation(), 7e6, "cash that left after the valuation is spoken for");
        // A range reaching the chain's current block is still refused: a snapshot describes blocks that exist.
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.InvalidRange.selector, uint64(5_000_090), uint64(5_000_100)));
        nav.propose(
            NAVRegistry.SnapshotInput({
                expectedId: 2,
                epochId: 2,
                fromBlock: 5_000_090,
                toBlock: 5_000_100,
                externalAssets: 1_000_000e6,
                externalLiabilities: 0,
                completeSupply: 8_000_000e18,
                inputsHash: keccak256("evidence 2"),
                algorithmVersion: keccak256("nav-full-v1")
            })
        );
    }

    // ============ RS05: budgets formed and not yet spent ============

    function test_RS05_UndrawnBudgetsAndTheCarryPoolAreReserved() public {
        _open(1, 900e6, 300e6, 200e6, 5000);
        assertEq(reservations.earmarked(), 500e6, "both budgets of the open period");
        vm.prank(executor);
        policy.draw(1, false, 120e6);
        vm.prank(executor);
        policy.draw(1, true, 50e6);
        assertEq(reservations.earmarked(), 330e6, "what was drawn is no longer earmarked");
        vm.prank(budgeter);
        policy.closePeriod(1);
        // Half of the 330 unspent carries forward and stays spoken for until the next period uses it.
        assertEq(policy.carryPool(), 165e6);
        assertEq(reservations.earmarked(), 165e6);
        _open(2, 0, 100e6, 100e6, 0);
        assertEq(policy.carryPool(), 0, "the carry went into the new period's budgets");
        assertEq(reservations.earmarked(), 165e6, "and is counted there instead, once");
        assertEq(reservations.reservedValue(), 165e6);
    }

    // ============ RS06: the consumer's base moves with it ============

    function test_RS06_TheStrategyBaseIsNetAssetsLessReservations() public {
        vm.roll(300);
        _confirmNav(1, 299);
        StrategyManager manager = new StrategyManager(timelock, IERC20(address(u)), nav, reservations, address(vault));
        vm.prank(timelock);
        manager.setLimits(
            StrategyManager.Limits({
                totalBps: 2500,
                perUnderlyingBps: 1000,
                cashFloorBps: 3000,
                maxPriceDeviationBps: 200,
                maxExitSlippageBps: 300,
                minRebalanceInterval: 1 hours,
                cashFloorAbsolute: 0,
                maxTicket: 100_000e6,
                navMaxAge: 30 days
            })
        );
        assertEq(manager.base(), 1_000_000e6);
        _open(1, 1_000e6, 300e6, 200e6, 0);
        assertEq(manager.base(), 1_000_000e6 - 500e6, "a period's budgets come off at once");
        _commit(IERC20(address(u)), 40_000e6);
        assertEq(manager.base(), 1_000_000e6 - 500e6 - 40_000e6, "and so does cash that left after the valuation");
    }
}
