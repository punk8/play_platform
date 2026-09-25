// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {NAVRegistry} from "../../src/platform/NAVRegistry.sol";
import {StrategyManager} from "../../src/platform/StrategyManager.sol";
import {StockTokenLPAdapter} from "../../src/platform/StockTokenLPAdapter.sol";
import {IStrategyAdapter} from "../../src/platform/interfaces/IStrategyAdapter.sol";
import {IReservations} from "../../src/platform/interfaces/IReservations.sol";
import {IStockTokenVenue, IStockTokenOracle} from "../../src/platform/interfaces/IStockTokenVenue.sol";
import {MockVenue, MockOracle, DishonestAdapter} from "./mocks/MockVenue.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract MockReservations is IReservations {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    function reservedValue() external view returns (uint256) {
        return value;
    }
}

/// @dev K4-1 (P3-STRATEGY-CONTRACT): V0.4 page 23's restricted external strategy. The page's four risk
/// baselines, its per-operation checks and its realized-result identity, each tested as a refusal rather
/// than as an intention.
contract StrategyManagerTest is Test {
    uint256 constant SCALE = 1e18;
    uint256 constant BPS = 10_000;
    uint256 constant CHALLENGE = 600;

    // NAV: 3,000,000 assets − 500,000 liabilities = 2,500,000 net; reservations 500,000 → base 2,000,000.
    uint256 constant ASSETS = 3_000_000e18;
    uint256 constant LIABILITIES = 500_000e18;
    uint256 constant RESERVED = 500_000e18;
    uint256 constant BASE = 2_000_000e18;

    uint16 constant TOTAL_BPS = 2500; // 25% → 500,000
    uint16 constant PER_BPS = 800; // 8% → 160,000
    uint16 constant CASH_BPS = 3000; // 30% → 600,000
    uint256 constant ABSOLUTE_FLOOR = 100_000e18;
    uint256 constant MAX_TICKET = 200_000e18;
    uint64 constant INTERVAL = 1 days;
    uint16 constant MAX_DEVIATION_BPS = 200;
    uint16 constant MAX_SLIPPAGE_BPS = 300;
    uint256 constant NAV_MAX_AGE = 30 days;

    bytes32 constant STOCK_A = keccak256("STOCK-A");
    bytes32 constant STOCK_B = keccak256("STOCK-B");

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal strategist = address(0x57A);
    address internal treasury = address(0x7EA5);
    address internal stranger = address(0x5713);

    MockERC20 internal usdg;
    NAVRegistry internal nav;
    MockReservations internal reservations;
    StrategyManager internal manager;
    MockVenue internal venueA;
    MockOracle internal oracleA;
    StockTokenLPAdapter internal adapterA;

    bytes32 internal adminRole;
    bytes32 internal strategistRole;
    bytes32 internal guardianRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(1_000_000);
        usdg = new MockERC20("USD Gateway", "USDG", 18);

        nav = new NAVRegistry(timelock, guardian, CHALLENGE);
        adminRole = nav.DEFAULT_ADMIN_ROLE();
        vm.startPrank(timelock);
        nav.grantRole(nav.PUBLISHER_ROLE(), publisher);
        nav.grantRole(nav.CONFIRMER_ROLE(), confirmer);
        vm.stopPrank();
        _confirmNav(1, ASSETS, LIABILITIES);

        reservations = new MockReservations();
        reservations.set(RESERVED);

        manager = new StrategyManager(timelock, IERC20(address(usdg)), nav, reservations, treasury);
        strategistRole = manager.STRATEGIST_ROLE();
        guardianRole = manager.GUARDIAN_ROLE();
        vm.startPrank(timelock);
        manager.grantRole(strategistRole, strategist);
        manager.grantRole(guardianRole, guardian);
        manager.setLimits(_limits());
        vm.stopPrank();

        (venueA, oracleA, adapterA) = _adapter(STOCK_A);
        vm.prank(timelock);
        manager.approveAdapter(adapterA, STOCK_A);

        usdg.mint(address(manager), 1_000_000e18);
        // The clock starts past the first interval so the first enter is not gated by it.
        vm.warp(block.timestamp + INTERVAL + 1);
    }

    // ============ helpers ============

    function _limits() internal pure returns (StrategyManager.Limits memory) {
        return StrategyManager.Limits({
            totalBps: TOTAL_BPS,
            perUnderlyingBps: PER_BPS,
            cashFloorBps: CASH_BPS,
            maxPriceDeviationBps: MAX_DEVIATION_BPS,
            maxExitSlippageBps: MAX_SLIPPAGE_BPS,
            minRebalanceInterval: INTERVAL,
            cashFloorAbsolute: ABSOLUTE_FLOOR,
            maxTicket: MAX_TICKET,
            navMaxAge: NAV_MAX_AGE
        });
    }

    function _confirmNav(uint256 id, uint256 assets, uint256 liabilities) internal {
        // Each snapshot has to cover blocks after the last one, so the chain moves on between them.
        vm.roll(block.number + 100);
        // A snapshot describes blocks that are already mined.
        uint64 to = uint64(block.number) - 1;
        vm.prank(publisher);
        nav.propose(
            NAVRegistry.SnapshotInput({
                expectedId: id,
                epochId: uint64(id),
                fromBlock: to - 10,
                toBlock: to,
                externalAssets: assets,
                externalLiabilities: liabilities,
                completeSupply: 8_000_000e18,
                inputsHash: keccak256(abi.encode("evidence", id)),
                algorithmVersion: keccak256("nav-calculator-v1")
            })
        );
        vm.warp(block.timestamp + CHALLENGE + 1);
        vm.prank(confirmer);
        nav.confirm(id);
    }

    function _adapter(bytes32 underlying)
        internal
        returns (MockVenue venue, MockOracle oracle, StockTokenLPAdapter adapter)
    {
        venue = new MockVenue(IERC20(address(usdg)));
        oracle = new MockOracle();
        adapter = new StockTokenLPAdapter(
            address(manager),
            IERC20(address(usdg)),
            underlying,
            IStockTokenVenue(address(venue)),
            IStockTokenOracle(address(oracle))
        );
    }

    function _enter(StockTokenLPAdapter adapter, uint256 amount) internal {
        vm.prank(strategist);
        manager.enter(adapter, amount, 0);
    }

    function _denied(address caller, bytes32 role, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory returned) = address(manager).call(data);
        assertFalse(ok, "the call was allowed when it should have been refused");
        assertEq(
            returned,
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role),
            "refused for the wrong reason"
        );
    }

    function _identity() internal view returns (int256) {
        return int256(manager.settledProceeds() + manager.feesNotAlreadyIncluded())
            - int256(manager.disposedCostBasis() + manager.executionCosts());
    }

    // ============ configuration ============

    function test_SM01_ConstructorAndConfigGuards() public {
        IERC20 a = IERC20(address(usdg));
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        new StrategyManager(address(0), a, nav, reservations, treasury);
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        new StrategyManager(timelock, IERC20(address(0)), nav, reservations, treasury);
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        new StrategyManager(timelock, a, NAVRegistry(address(0)), reservations, treasury);
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        new StrategyManager(timelock, a, nav, IReservations(address(0)), treasury);
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        new StrategyManager(timelock, a, nav, reservations, address(0));

        StrategyManager.Limits memory bad = _limits();
        bad.totalBps = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.perUnderlyingBps = TOTAL_BPS + 1; // a single asset cannot exceed the whole book
        _limitsRefused(bad);
        bad = _limits();
        bad.cashFloorBps = uint16(BPS + 1);
        _limitsRefused(bad);
        bad = _limits();
        bad.maxTicket = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.navMaxAge = 0;
        _limitsRefused(bad);

        _denied(stranger, adminRole, abi.encodeCall(manager.setLimits, (_limits())));
    }

    function _limitsRefused(StrategyManager.Limits memory bad) internal {
        vm.prank(timelock);
        vm.expectRevert(StrategyManager.InvalidConfig.selector);
        manager.setLimits(bad);
    }

    function test_SM02_ApprovingAnAdapterNamesAnAssetAndAVenue() public {
        (,, StockTokenLPAdapter fresh) = _adapter(STOCK_B);

        _denied(stranger, adminRole, abi.encodeCall(manager.approveAdapter, (fresh, STOCK_B)));

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.WrongUnderlying.selector, address(fresh)));
        manager.approveAdapter(fresh, STOCK_A); // the name the admin passes must be the one the adapter says

        MockERC20 other = new MockERC20("Other", "OTH", 18);
        MockVenue v = new MockVenue(IERC20(address(other)));
        MockOracle o = new MockOracle();
        StockTokenLPAdapter wrongAsset = new StockTokenLPAdapter(
            address(manager),
            IERC20(address(other)),
            STOCK_B,
            IStockTokenVenue(address(v)),
            IStockTokenOracle(address(o))
        );
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.WrongAsset.selector, address(wrongAsset)));
        manager.approveAdapter(wrongAsset, STOCK_B);

        vm.prank(timelock);
        manager.approveAdapter(fresh, STOCK_B);
        assertTrue(manager.adapterOf(address(fresh)).approved);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.AlreadyKnown.selector, address(fresh)));
        manager.approveAdapter(fresh, STOCK_B);
    }

    // ============ the base ============

    function test_SM03_TheBaseIsNetAssetsMinusWhatIsAlreadyPromised() public {
        assertEq(manager.base(), BASE, "net assets minus reservations");

        reservations.set(RESERVED * 2);
        assertEq(manager.base(), ASSETS - LIABILITIES - RESERVED * 2, "a new reservation lowers it at once");

        // Reservations larger than net assets floor the base at zero rather than underflowing.
        reservations.set(ASSETS);
        assertEq(manager.base(), 0);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.TotalQuotaExceeded.selector, uint256(1e18), uint256(0)));
        manager.enter(adapterA, 1e18, 0);
    }

    function test_SM04_AStaleOrMissingNAVStopsNewRisk() public {
        vm.warp(block.timestamp + NAV_MAX_AGE + 1);
        vm.prank(strategist);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        manager.enter(adapterA, 1e18, 0);

        // A fresh confirmed snapshot restores it — nothing else had to change.
        _confirmNav(2, ASSETS, LIABILITIES);
        _enter(adapterA, 1e18);
        assertEq(manager.deployed(), 1e18);
    }

    // ============ the four risk baselines ============

    function test_SM05_TheTotalQuotaBindsAcrossEveryUnderlyingTogether() public {
        uint256 totalCap = (BASE * TOTAL_BPS) / BPS; // 500,000
        uint256 each = (BASE * PER_BPS) / BPS; // 160,000, the most one underlying may hold
        // Enough cash that the floor is not what stops it: this test is about the total quota.
        usdg.mint(treasury, 2_000_000e18);

        bytes32[3] memory names = [STOCK_B, keccak256("STOCK-C"), keccak256("STOCK-D")];
        StockTokenLPAdapter[3] memory more;
        for (uint256 i = 0; i < names.length; i++) {
            (,, more[i]) = _adapter(names[i]);
            vm.prank(timelock);
            manager.approveAdapter(more[i], names[i]);
        }

        _enter(adapterA, each);
        vm.warp(block.timestamp + INTERVAL + 1);
        _enter(more[0], each);
        vm.warp(block.timestamp + INTERVAL + 1);
        _enter(more[1], each);
        assertEq(manager.deployed(), each * 3, "480,000 against a 500,000 cap");

        // Each of these is inside its own per-asset limit; together they are not inside the total.
        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.TotalQuotaExceeded.selector, each * 4, totalCap));
        manager.enter(more[2], each, 0);
        assertEq(manager.deployed(), each * 3, "and the refusal left the book where it was");
    }

    function test_SM06_OneUnderlyingCannotBeSplitAcrossPools() public {
        uint256 assetCap = (BASE * PER_BPS) / BPS;
        // Two adapters, two pools, the **same** instrument.
        (,, StockTokenLPAdapter twin) = _adapter(STOCK_A);
        vm.prank(timelock);
        manager.approveAdapter(twin, STOCK_A);

        _enter(adapterA, assetCap);
        assertEq(manager.exposureOf(STOCK_A), assetCap);

        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(StrategyManager.ConcentrationExceeded.selector, STOCK_A, assetCap + 1e18, assetCap)
        );
        manager.enter(twin, 1e18, 0);
    }

    function test_SM07_TheCashFloorIsTheLargerOfTheTwo() public {
        uint256 ratioFloor = (BASE * CASH_BPS) / BPS; // 600,000
        assertEq(manager.cashFloor(), ratioFloor, "the ratio binds while it is the larger");

        // The source states the floor against the Treasury, not against one contract's balance, so this
        // counts both sides of the wall.
        assertEq(manager.cash(), 1_000_000e18, "what the manager holds");
        usdg.mint(treasury, 400_000e18);
        assertEq(manager.cash(), 1_400_000e18, "plus what the vault holds");

        StrategyManager.Limits memory big = _limits();
        big.cashFloorAbsolute = ratioFloor * 3; // 1,800,000
        vm.prank(timelock);
        manager.setLimits(big);
        assertEq(manager.cashFloor(), ratioFloor * 3, "the absolute floor binds when it is the larger");

        // 1,400,000 held against an 1,800,000 floor, so nothing may be deployed at all.
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(
                StrategyManager.CashBelowFloor.selector, uint256(1_400_000e18) - 1e18, ratioFloor * 3
            )
        );
        manager.enter(adapterA, 1e18, 0);
    }

    function test_SM08_ZeroLeverageIsCheckedBeforeAndAfter() public {
        DishonestAdapter levered = new DishonestAdapter(address(manager), IERC20(address(usdg)), STOCK_B);
        levered.setDebt(1);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.Leveraged.selector, address(levered), uint256(1)));
        manager.approveAdapter(IStrategyAdapter(address(levered)), STOCK_B);

        // Clean at approval, borrowing afterwards: the check after the call is the one that catches it.
        levered.setDebt(0);
        vm.prank(timelock);
        manager.approveAdapter(IStrategyAdapter(address(levered)), STOCK_B);
        levered.setDebt(7);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.Leveraged.selector, address(levered), uint256(7)));
        manager.enter(IStrategyAdapter(address(levered)), 1e18, 0);
    }

    // ============ the per-operation checks ============

    function test_SM09_EveryHealthCheckIsItsOwnRefusal() public {
        oracleA.setAssetValid(false);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.AssetOrVenueInvalid.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
        oracleA.setAssetValid(true);

        oracleA.setVenueValid(false);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.AssetOrVenueInvalid.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
        oracleA.setVenueValid(true);

        oracleA.setPriceValid(false);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.PriceInvalid.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
        oracleA.setPriceValid(true);

        oracleA.setHalted(true);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.Halted.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
        oracleA.setHalted(false);

        // 3% apart, against a 2% cap.
        oracleA.setPrices(1e18, 1.03e18);
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(
                StrategyManager.PriceDeviation.selector, uint256(1e18), uint256(1.03e18), uint256(MAX_DEVIATION_BPS)
            )
        );
        manager.enter(adapterA, 1e18, 0);
        oracleA.setPrices(1e18, 1e18);

        venueA.setRoutable(false);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NoExitRoute.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
        venueA.setRoutable(true);

        _enter(adapterA, 1000e18);
    }

    function test_SM10_AnExitThatWouldCostTooMuchStopsNewRisk() public {
        _enter(adapterA, 1000e18);
        // Leaving would now return 90% of the position, against a 3% cap.
        venueA.setExitFactor(0.9e18);
        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(
                StrategyManager.ExitSlippage.selector, uint256(1000e18), uint256(900e18), uint256(MAX_SLIPPAGE_BPS)
            )
        );
        manager.enter(adapterA, 1e18, 0);
    }

    function test_SM11_TheTicketCapAndTheRebalanceInterval() public {
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.TicketTooLarge.selector, MAX_TICKET + 1, MAX_TICKET));
        manager.enter(adapterA, MAX_TICKET + 1, 0);

        _enter(adapterA, 1000e18);
        uint64 earliest = uint64(block.timestamp) + INTERVAL;
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.TooSoon.selector, earliest));
        manager.enter(adapterA, 1000e18, 0);

        vm.warp(earliest);
        _enter(adapterA, 1000e18);
        assertEq(manager.deployed(), 2000e18);
    }

    // ============ leaving ============

    function test_SM12_NothingThatBarsNewRiskEverBarsLeaving() public {
        _enter(adapterA, 1000e18);

        // Every gate at once: paused, halted, invalid price, invalid venue, no route, revoked, and a NAV so
        // stale that `base()` itself reverts.
        vm.prank(guardian);
        manager.setEnteringPaused(true);
        oracleA.setHalted(true);
        oracleA.setPriceValid(false);
        oracleA.setVenueValid(false);
        venueA.setRoutable(false);
        vm.prank(guardian);
        manager.revokeAdapter(address(adapterA));
        vm.warp(block.timestamp + NAV_MAX_AGE + 1);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        manager.base();

        uint256 before = usdg.balanceOf(address(manager));
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        assertGt(usdg.balanceOf(address(manager)), before, "the money came back anyway");
        assertEq(manager.deployed(), 0, "and the book is clear");
        assertEq(manager.exposureOf(STOCK_A), 0);
    }

    function test_SM13_TheGuardianMayLeaveButNeverEnter() public {
        _denied(guardian, strategistRole, abi.encodeCall(manager.enter, (adapterA, 1e18, 0)));
        _enter(adapterA, 1000e18);
        vm.prank(guardian);
        manager.exit(adapterA, uint16(BPS), 0);
        assertEq(manager.deployed(), 0);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotAuthorized.selector, stranger));
        manager.exit(adapterA, uint16(BPS), 0);
    }

    // ============ an adapter that lies ============

    function test_SM14_AnAdapterIsNeverTakenAtItsWord() public {
        DishonestAdapter liar = new DishonestAdapter(address(manager), IERC20(address(usdg)), STOCK_B);
        vm.prank(timelock);
        manager.approveAdapter(IStrategyAdapter(address(liar)), STOCK_B);

        // Takes 1000, says it took 500.
        liar.setKeepSome(true);
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(StrategyManager.AdapterMisreported.selector, uint256(500e18), uint256(1000e18))
        );
        manager.enter(IStrategyAdapter(address(liar)), 1000e18, 0);

        liar.setKeepSome(false);
        vm.prank(strategist);
        manager.enter(IStrategyAdapter(address(liar)), 1000e18, 0);

        // Pays back 400, claims 900.
        liar.setExitProceeds(400e18);
        liar.setOverstate(500e18);
        vm.prank(strategist);
        vm.expectRevert(
            abi.encodeWithSelector(StrategyManager.AdapterMisreported.selector, uint256(900e18), uint256(400e18))
        );
        manager.exit(IStrategyAdapter(address(liar)), uint16(BPS), 0);
    }

    // ============ the realized result ============

    function test_SM15_TheRealizedIdentityHoldsThroughAProfitAndALoss() public {
        _enter(adapterA, 100_000e18);
        assertEq(_identity(), 0, "nothing settled, nothing booked");
        assertEq(manager.realizedNetResult(), 0);

        // A profit: fees accrue and the pool pays out more than it took.
        venueA.accrueFees(3_000e18);
        usdg.mint(address(venueA), 3_000e18);
        venueA.setExitFactor(1.05e18);
        usdg.mint(address(venueA), 5_000e18);
        venueA.setExecutionCostBps(100);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS / 2), 0);

        assertEq(manager.disposedCostBasis(), 50_000e18, "half the basis left with half the position");
        assertGt(manager.settledProceeds(), 0);
        assertGt(manager.executionCosts(), 0, "the venue charged to get out");
        assertEq(manager.realizedNetResult(), _identity(), "the identity is the contract's own arithmetic");
        assertGt(manager.realizedNetResult(), 0, "this half was a profit");
        assertEq(manager.lossRecoverable(), 0, "and there is no loss to recover");

        // A loss on the rest.
        venueA.setExitFactor(0.5e18);
        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        assertEq(manager.disposedCostBasis(), 100_000e18, "the whole basis is now disposed");
        assertEq(manager.deployed(), 0);
        assertEq(manager.realizedNetResult(), _identity());
        assertLt(manager.realizedNetResult(), 0, "taken together it is a loss");
    }

    function test_SM15b_AnExecutionCostIsCountedOnceNotTwice() public {
        _enter(adapterA, 100_000e18);
        // The pool pays out 5% more than it took, and charges 1% of that to get out.
        venueA.setExitFactor(1.05e18);
        usdg.mint(address(venueA), 5_000e18);
        venueA.setExecutionCostBps(100);
        uint256 before = usdg.balanceOf(address(manager));
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        uint256 arrived = usdg.balanceOf(address(manager)) - before;
        assertEq(arrived, 103_950e18, "105,000 less 1% on the way out");
        assertEq(manager.executionCosts(), 1_050e18);
        assertEq(manager.settledProceeds(), 105_000e18, "booked gross, before the cost");
        // The result is exactly the cash that came back less the cash that went in: 3,950, not 3,950 - 1,050.
        assertEq(manager.realizedNetResult(), int256(arrived) - int256(100_000e18));
        assertEq(manager.realizedNetResult(), _identity());
    }

    function test_SM15c_AStrangersTransferToTheAdapterCannotStopEnteringOrLeaving() public {
        // Somebody sends the adapter tokens of their own, before the manager ever uses it.
        usdg.mint(address(adapterA), 7e18);
        _enter(adapterA, 10_000e18);
        assertEq(manager.deployed(), 10_000e18, "the manager's ticket and nothing else was spent");
        usdg.mint(address(adapterA), 5e18);
        uint256 before = usdg.balanceOf(address(manager));
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        assertEq(usdg.balanceOf(address(manager)) - before, 10_000e18, "the exit brought back its own proceeds");
        assertEq(usdg.balanceOf(address(adapterA)), 12e18, "and left the stranger's tokens where they were sent");
    }

    function test_SM16_FeesSettledElsewhereAreTheirOwnTerm() public {
        DishonestAdapter outside = new DishonestAdapter(address(manager), IERC20(address(usdg)), STOCK_B);
        vm.prank(timelock);
        manager.approveAdapter(IStrategyAdapter(address(outside)), STOCK_B);
        vm.prank(strategist);
        manager.enter(IStrategyAdapter(address(outside)), 1000e18, 0);

        // Nothing comes back through the transfer, but 40 of fees reached the treasury another way.
        outside.setExitProceeds(0);
        outside.setFeesOutside(40e18);
        vm.prank(strategist);
        manager.exit(IStrategyAdapter(address(outside)), uint16(BPS), 0);

        assertEq(manager.settledProceeds(), 0);
        assertEq(manager.feesNotAlreadyIncluded(), 40e18, "the term exists and carries only this");
        assertEq(manager.disposedCostBasis(), 1000e18);
        assertEq(manager.realizedNetResult(), int256(40e18) - int256(1000e18));
        assertEq(manager.realizedNetResult(), _identity());
    }

    function test_SM17_AHistoricalLossIsRecoveredExactlyOnce() public {
        _enter(adapterA, 100_000e18);
        venueA.setExitFactor(0.6e18);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);

        uint256 loss = uint256(-manager.realizedNetResult());
        assertEq(manager.lossRecoverable(), loss);

        _denied(stranger, adminRole, abi.encodeCall(manager.recogniseLoss, (1e18)));

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotRecoverable.selector, loss + 1, loss));
        manager.recogniseLoss(loss + 1);

        vm.prank(timelock);
        manager.recogniseLoss(loss / 2);
        assertEq(manager.lossRecoverable(), loss - loss / 2, "half taken, half still outstanding");
        vm.prank(timelock);
        manager.recogniseLoss(loss - loss / 2);
        assertEq(manager.lossRecoverable(), 0, "all of it taken");

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotRecoverable.selector, uint256(1), uint256(0)));
        manager.recogniseLoss(1);
        assertEq(manager.lossRecovered(), loss, "and the record of what was taken stays");
    }

    function test_SM18_ALaterProfitNeverReopensARecoveredLoss() public {
        _enter(adapterA, 100_000e18);
        venueA.setExitFactor(0.6e18);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        uint256 loss = uint256(-manager.realizedNetResult());
        vm.prank(timelock);
        manager.recogniseLoss(loss);

        // A later profit large enough to wipe the cumulative loss out entirely.
        vm.warp(block.timestamp + INTERVAL + 1);
        _enter(adapterA, 100_000e18);
        venueA.setExitFactor(2e18);
        usdg.mint(address(venueA), 200_000e18);
        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);

        assertGt(manager.realizedNetResult(), 0, "cumulatively in profit now");
        assertEq(manager.lossRecoverable(), 0, "and there is nothing further to recover");
        assertEq(manager.lossRecovered(), loss, "what was already taken is not taken back either");
    }

    // ============ disclosure, not ledger ============

    function test_SM19_RelativeHODLIsADisclosureAndNeverTouchesTheLedger() public {
        _enter(adapterA, 100_000e18);
        int256 before = manager.realizedNetResult();

        assertEq(manager.relativeHODL(120e18, 100e18), int256(20e18));
        assertEq(manager.relativeHODL(80e18, 100e18), -int256(20e18), "it can be negative");
        assertEq(manager.relativeHODL(0, 0), int256(0));

        assertEq(manager.realizedNetResult(), before, "reading it changed nothing");
        assertEq(manager.settledProceeds(), 0);
        assertEq(manager.feesNotAlreadyIncluded(), 0);
    }

    function test_SM20_ACorporateMultiplierIsAppliedExactlyOnce() public {
        IStrategyAdapter.Health memory h = IStrategyAdapter.Health({
            assetValid: true,
            venueValid: true,
            priceValid: true,
            halted: false,
            oraclePrice: 100e18,
            poolPrice: 100e18,
            corporateMultiplier: 2e18,
            oracleIncludesMultiplier: false
        });
        assertEq(manager.adjustedPrice(h), 200e18, "not in the oracle, so it is applied here");

        h.oracleIncludesMultiplier = true;
        vm.expectRevert(StrategyManager.MultiplierAppliedTwice.selector);
        manager.adjustedPrice(h);

        h.corporateMultiplier = SCALE;
        assertEq(manager.adjustedPrice(h), 100e18, "already in the oracle, so it is left alone");

        h.corporateMultiplier = 0;
        vm.expectRevert(StrategyManager.MultiplierAppliedTwice.selector);
        manager.adjustedPrice(h);

        // And the live path uses it: a 2x split not yet in the oracle doubles the price the deviation check
        // compares against, so a pool that has already priced the split agrees instead of looking 50% off.
        oracleA.setPrices(1e18, 2e18);
        oracleA.setMultiplier(2e18, false);
        _enter(adapterA, 1000e18);
        assertEq(manager.deployed(), 1000e18);
    }

    function test_SM24_PausingStopsNewPositionsAndNothingElse() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotAuthorized.selector, stranger));
        manager.setEnteringPaused(true);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotAuthorized.selector, stranger));
        manager.revokeAdapter(address(adapterA));

        vm.prank(guardian);
        manager.setEnteringPaused(true);
        vm.prank(strategist);
        vm.expectRevert(StrategyManager.EnteringPaused.selector);
        manager.enter(adapterA, 1e18, 0);

        vm.prank(timelock);
        manager.setEnteringPaused(false);
        _enter(adapterA, 1000e18);
        assertEq(manager.deployed(), 1000e18, "unpausing needs nothing else to change");
    }

    function test_SM25_PartialExitsLeaveTheRestAndAFullExitClearsIt() public {
        // An odd basis, so a partial share does not divide evenly.
        uint256 amount = 100_000e18 + 7;
        _enter(adapterA, amount);
        assertEq(manager.adapterOf(address(adapterA)).costBasis, amount);

        vm.prank(strategist);
        manager.exit(adapterA, 3333, 0);
        uint256 expected = (amount * 3333) / BPS;
        assertEq(manager.disposedCostBasis(), expected, "the floor of the share, not a rounded guess");
        assertEq(manager.adapterOf(address(adapterA)).costBasis, amount - expected, "the rest stays on the book");
        assertEq(manager.deployed(), amount - expected);
        assertEq(manager.exposureOf(STOCK_A), amount - expected);

        vm.warp(block.timestamp + INTERVAL + 1);
        vm.prank(strategist);
        manager.exit(adapterA, uint16(BPS), 0);
        assertEq(manager.adapterOf(address(adapterA)).costBasis, 0, "a full exit leaves no dust");
        assertEq(manager.deployed(), 0);
        assertEq(manager.exposureOf(STOCK_A), 0);
        assertEq(manager.disposedCostBasis(), amount, "and the whole basis was disposed exactly once");
    }

    function test_SM26_InputGuards() public {
        StrategyManager.Limits memory bad = _limits();
        bad.maxPriceDeviationBps = uint16(BPS + 1);
        _limitsRefused(bad);
        bad = _limits();
        bad.maxExitSlippageBps = uint16(BPS + 1);
        _limitsRefused(bad);

        vm.prank(timelock);
        vm.expectRevert(StrategyManager.ZeroAddress.selector);
        manager.approveAdapter(IStrategyAdapter(address(0)), STOCK_B);

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotKnown.selector, stranger));
        manager.revokeAdapter(stranger);

        (,, StockTokenLPAdapter unknown) = _adapter(STOCK_B);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotKnown.selector, address(unknown)));
        manager.enter(unknown, 1e18, 0);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotKnown.selector, address(unknown)));
        manager.exit(unknown, uint16(BPS), 0);

        vm.prank(strategist);
        vm.expectRevert(StrategyManager.NothingHappened.selector);
        manager.enter(adapterA, 0, 0);

        vm.prank(strategist);
        vm.expectRevert(StrategyManager.InvalidConfig.selector);
        manager.exit(adapterA, 0, 0);
        vm.prank(strategist);
        vm.expectRevert(StrategyManager.InvalidConfig.selector);
        manager.exit(adapterA, uint16(BPS) + 1, 0);

        // Revoked last: it stops new positions, and the checks above still had to be reachable without it.
        vm.prank(guardian);
        manager.revokeAdapter(address(adapterA));
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.NotApproved.selector, address(adapterA)));
        manager.enter(adapterA, 1e18, 0);
    }

    function test_SM27_AVenueThatTakesNothingIsNotAPosition() public {
        venueA.setRefuseSome(true);
        // Half of one wei is nothing, so the venue takes nothing and the manager books nothing.
        vm.prank(strategist);
        vm.expectRevert(StrategyManager.NothingHappened.selector);
        manager.enter(adapterA, 1, 0);
        assertEq(manager.deployed(), 0);
    }

    function test_SM28_AnAdapterThatBorrowsWhileLeavingIsCaughtToo() public {
        DishonestAdapter borrower = new DishonestAdapter(address(manager), IERC20(address(usdg)), STOCK_B);
        vm.prank(timelock);
        manager.approveAdapter(IStrategyAdapter(address(borrower)), STOCK_B);
        vm.prank(strategist);
        manager.enter(IStrategyAdapter(address(borrower)), 1000e18, 0);

        borrower.setExitProceeds(500e18);
        borrower.setDebt(3);
        vm.prank(strategist);
        vm.expectRevert(abi.encodeWithSelector(StrategyManager.Leveraged.selector, address(borrower), uint256(3)));
        manager.exit(IStrategyAdapter(address(borrower)), uint16(BPS), 0);
    }

    function test_SM29_TheAdaptersOwnGuards() public {
        vm.expectRevert(StockTokenLPAdapter.ZeroAddress.selector);
        new StockTokenLPAdapter(
            address(0),
            IERC20(address(usdg)),
            STOCK_B,
            IStockTokenVenue(address(venueA)),
            IStockTokenOracle(address(oracleA))
        );
        vm.expectRevert(StockTokenLPAdapter.ZeroAddress.selector);
        new StockTokenLPAdapter(
            address(manager),
            IERC20(address(usdg)),
            bytes32(0),
            IStockTokenVenue(address(venueA)),
            IStockTokenOracle(address(oracleA))
        );
        vm.expectRevert(StockTokenLPAdapter.ZeroAddress.selector);
        new StockTokenLPAdapter(
            address(manager),
            IERC20(address(usdg)),
            STOCK_B,
            IStockTokenVenue(address(0)),
            IStockTokenOracle(address(oracleA))
        );
        vm.expectRevert(StockTokenLPAdapter.ZeroAddress.selector);
        new StockTokenLPAdapter(
            address(manager),
            IERC20(address(usdg)),
            STOCK_B,
            IStockTokenVenue(address(venueA)),
            IStockTokenOracle(address(0))
        );

        // Called with nothing in hand, or for nothing, it refuses rather than pretending.
        vm.prank(address(manager));
        vm.expectRevert(StockTokenLPAdapter.NothingToEnter.selector);
        adapterA.enter(1e18, 0);

        usdg.mint(address(adapterA), 1e18);
        vm.prank(address(manager));
        vm.expectRevert(StockTokenLPAdapter.NothingToEnter.selector);
        adapterA.enter(0, 0);

        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(StockTokenLPAdapter.InvalidShare.selector, uint16(0)));
        adapterA.exit(0, 0);
        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(StockTokenLPAdapter.InvalidShare.selector, uint16(BPS + 1)));
        adapterA.exit(BPS + 1, 0);
    }

    // ============ the dedicated vaults ============

    function test_SM21_ThereIsNoPathFromHereToADedicatedVault() public view {
        // The absence is the guarantee, so the ABI is the evidence. Nothing here names a vault, and the only
        // outbound transfer that is not an adapter's is `sweep`, which can pay one address: the treasury.
        assertEq(manager.TREASURY(), treasury);
        string[4] memory forbidden = [
            "withdrawFrom(address,address,uint256)",
            "rescue(address,address,uint256)",
            "setTreasury(address)",
            "transferAnyAsset(address,address,uint256)"
        ];
        for (uint256 i = 0; i < forbidden.length; i++) {
            (bool ok,) = address(manager).staticcall(abi.encodeWithSignature(forbidden[i], treasury, treasury, 1));
            assertFalse(ok, string.concat("the manager answered ", forbidden[i]));
        }
    }

    function test_SM22_SweepReturnsCashAndOnlyToTheTreasury() public {
        _denied(stranger, adminRole, abi.encodeCall(manager.sweep, (1e18)));
        uint256 before = usdg.balanceOf(treasury);
        vm.prank(timelock);
        manager.sweep(250_000e18);
        assertEq(usdg.balanceOf(treasury) - before, 250_000e18);
        vm.prank(timelock);
        vm.expectRevert(StrategyManager.NothingHappened.selector);
        manager.sweep(0);
    }

    // ============ the adapter itself ============

    function test_SM23_TheAdapterAnswersToTheManagerAndCannotBorrow() public {
        assertEq(adapterA.debtValue(), 0, "a literal zero, with no path to anything else");
        vm.prank(stranger);
        vm.expectRevert(StockTokenLPAdapter.OnlyManager.selector);
        adapterA.enter(1e18, 0);
        vm.prank(stranger);
        vm.expectRevert(StockTokenLPAdapter.OnlyManager.selector);
        adapterA.exit(BPS, 0);

        // Whatever the venue will not take comes straight back, so the manager's books stay exact.
        venueA.setRefuseSome(true);
        _enter(adapterA, 1000e18);
        assertEq(manager.deployed(), 500e18, "only what the venue actually took is deployed");
        assertEq(usdg.balanceOf(address(adapterA)), 0, "and the adapter keeps nothing");
    }
}
