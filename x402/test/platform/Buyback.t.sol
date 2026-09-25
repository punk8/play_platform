// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {CapitalAllocationPolicy} from "../../src/platform/CapitalAllocationPolicy.sol";
import {BuybackExecutor} from "../../src/platform/BuybackExecutor.sol";
import {CapitalAllocationController} from "../../src/platform/CapitalAllocationController.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {TreasuryVault} from "../../src/platform/TreasuryVault.sol";
import {IEpochManager} from "../../src/platform/interfaces/IEpochManager.sol";
import {IPOTSupply} from "../../src/platform/interfaces/IPOTSupply.sol";
import {IPurchasedPotLedger} from "../../src/platform/interfaces/IPurchasedPotLedger.sol";
import {ITreasuryVault} from "../../src/platform/interfaces/ITreasuryVault.sol";
import {IBuybackVenue} from "../../src/platform/interfaces/IBuybackVenue.sol";
import {MockBuybackVenue} from "./mocks/MockBuybackVenue.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

/// @dev K3-2 (P3-BUYBACK-CONTRACT): V0.4 page 25. The card stage 3 was missing. Four destinations with four
/// sets of books, a budget decided before the period it governs, and three guarantees that are absences.
contract BuybackTest is Test {
    uint256 constant BPS = 10_000;
    uint256 constant SCALE = 1e18;
    uint256 constant GENESIS = 8_000_000e18;
    uint256 constant MAX_SUPPLY = 10_000_000e18;

    // The period's own books. D-K6 is undecided, so these are inputs with no defaults.
    uint256 constant SURPLUS = 1_000_000e18;
    uint256 constant COSTS = 200_000e18;
    uint256 constant LOSS = 100_000e18;
    uint256 constant CASH_FLOOR = 300_000e18;
    uint256 constant AVAILABLE = SURPLUS - COSTS - LOSS - CASH_FLOOR; // 400,000

    uint256 constant BUYBACK_BUDGET = 300_000e18;
    uint256 constant PARTNER_BUDGET = 50_000e18;
    uint16 constant CARRY_BPS = 5000;

    uint256 constant MAX_BATCH = 100_000e18;
    uint256 constant MIN_DEPTH = 500_000e18;
    uint16 constant MAX_SLIPPAGE_BPS = 200;
    uint16 constant MAX_PARTICIPATION_BPS = 1000;
    uint64 constant MAX_PRICE_AGE = 600;
    /// @dev 2% of the complete supply a month: 160,000 POT at genesis.
    uint256 constant MONTHLY_CAP_BPS = 200;

    address internal timelock = address(0x71);
    address internal budgeter = address(0xB0D);
    address internal executor = address(0xE8);
    address internal guardian = address(0x6047);
    address internal rewardReserve = address(0xEE5E);
    address internal liquidityVault = address(0x11D);
    address internal partnerReserve = address(0xBA57);
    address internal treasury = address(0x7EA5);
    address internal stranger = address(0x5713);

    MockERC20 internal cash;
    POTToken internal pot;
    CapitalAllocationPolicy internal policy;
    /// @dev The real budget ledger, so a partner purchase is counted where every other reward commitment is.
    CapitalAllocationController internal ledger;
    BuybackExecutor internal buyback;
    MockBuybackVenue internal venue;

    bytes32 internal adminRole;
    bytes32 internal budgetRole;
    bytes32 internal executorRole;
    bytes32 internal policyExecutorRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        cash = new MockERC20("Cash", "USD", 18);

        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, GENESIS);
        pot = new POTToken("Playpot", "POT", GENESIS, MAX_SUPPLY, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();

        policy = new CapitalAllocationPolicy(timelock);
        EpochManager epochs = new EpochManager(block.timestamp, 30 days, 3);
        ledger = new CapitalAllocationController(
            timelock,
            IPOTSupply(address(pot)),
            IEpochManager(address(epochs)),
            ITreasuryVault(address(new TreasuryVault(timelock))),
            MONTHLY_CAP_BPS
        );
        buyback = new BuybackExecutor(
            timelock,
            IERC20(address(cash)),
            ERC20Burnable(address(pot)),
            policy,
            IPurchasedPotLedger(address(ledger)),
            rewardReserve,
            liquidityVault,
            partnerReserve
        );

        adminRole = policy.DEFAULT_ADMIN_ROLE();
        budgetRole = policy.BUDGET_ROLE();
        policyExecutorRole = policy.EXECUTOR_ROLE();
        executorRole = buyback.EXECUTOR_ROLE();

        vm.startPrank(timelock);
        policy.grantRole(budgetRole, budgeter);
        policy.grantRole(policyExecutorRole, address(buyback));
        buyback.grantRole(executorRole, executor);
        buyback.grantRole(buyback.GUARDIAN_ROLE(), guardian);
        buyback.setLimits(_limits());
        ledger.grantRole(ledger.PURCHASE_ROLE(), address(buyback));
        vm.stopPrank();

        venue = new MockBuybackVenue(IERC20(address(cash)), IERC20(address(pot)));
        vm.prank(timelock);
        buyback.setVenue(IBuybackVenue(address(venue)), true);
        // Deep enough that the participation rate is not what binds by default; the tests that are about
        // participation set it themselves.
        venue.setPeriodVolume(10_000_000e18);
        // The venue holds POT to sell and the executor holds cash to spend.
        vm.prank(treasury);
        pot.transfer(address(venue), 1_000_000e18);
        cash.mint(address(buyback), 1_000_000e18);

        _openPeriod(1);
    }

    // ============ helpers ============

    function _limits() internal pure returns (BuybackExecutor.Limits memory) {
        return BuybackExecutor.Limits({
            maxBatch: MAX_BATCH,
            minDepth: MIN_DEPTH,
            maxSlippageBps: MAX_SLIPPAGE_BPS,
            maxParticipationBps: MAX_PARTICIPATION_BPS,
            maxPriceAge: MAX_PRICE_AGE
        });
    }

    function _input() internal pure returns (CapitalAllocationPolicy.PeriodInput memory) {
        return CapitalAllocationPolicy.PeriodInput({
            surplus: SURPLUS,
            approvedCosts: COSTS,
            lossToRecover: LOSS,
            cashFloor: CASH_FLOOR,
            evidenceHash: keccak256("period-evidence-v1")
        });
    }

    function _openPeriod(uint64 id) internal {
        vm.startPrank(budgeter);
        policy.setPolicy(id, BUYBACK_BUDGET, PARTNER_BUDGET, CARRY_BPS);
        policy.openPeriod(id, _input());
        vm.stopPrank();
    }

    function _buy(BuybackExecutor.Destination d, uint256 spend) internal {
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        buyback.execute(1, d, IBuybackVenue(address(venue)), spend, 0);
    }

    function _denied(address caller, address target, bytes32 role, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory returned) = target.call(data);
        assertFalse(ok, "the call was allowed when it should have been refused");
        assertEq(
            returned,
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role),
            "refused for the wrong reason"
        );
    }

    // ============ the policy ============

    function test_BB01_APolicyIsOnlyEverSetForAPeriodThatHasNotStarted() public {
        _denied(stranger, address(policy), budgetRole, abi.encodeCall(policy.setPolicy, (5, 1, 1, 0)));

        // Period 1 is open, so 1 and anything before it are refused.
        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotInFuture.selector, uint64(1), uint64(1)));
        policy.setPolicy(1, 1, 1, 0);

        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotInFuture.selector, uint64(0), uint64(1)));
        policy.setPolicy(0, 1, 1, 0);

        vm.prank(budgeter);
        vm.expectRevert(CapitalAllocationPolicy.InvalidConfig.selector);
        policy.setPolicy(2, 1, 1, uint16(BPS) + 1);

        vm.prank(budgeter);
        policy.setPolicy(2, 1, 1, 0);
        assertTrue(policy.policyOf(2).set, "a future period is fine");
    }

    function test_BB02_TheBudgetIsComputedFromThePeriodsOwnBooks() public view {
        CapitalAllocationPolicy.Period memory p = policy.periodOf(1);
        // 1,000,000 − 200,000 − 100,000 − 300,000 = 400,000 available; the policy asks for 300,000 + 50,000.
        assertEq(p.buybackBudget, BUYBACK_BUDGET, "F_buyback");
        assertEq(p.partnerBudget, PARTNER_BUDGET, "F_partnerPOT is its own purse");
        assertLe(p.buybackBudget + p.partnerBudget, AVAILABLE, "nothing beyond what was available");
    }

    function test_BB03_CostsLossesAndTheCashFloorAllComeOffFirst() public {
        // A period whose costs, loss and floor swallow the whole surplus has nothing of its own to spend, and that
        // is a normal outcome rather than an error. Periods run one at a time, so period 1 closes first.
        vm.startPrank(budgeter);
        policy.closePeriod(1);
        uint256 carried = policy.carryPool();
        policy.setPolicy(2, BUYBACK_BUDGET, PARTNER_BUDGET, 0);
        policy.openPeriod(
            2,
            CapitalAllocationPolicy.PeriodInput({
                surplus: 100e18,
                approvedCosts: 100e18,
                lossToRecover: 50e18,
                cashFloor: 10e18,
                evidenceHash: keccak256("lean")
            })
        );
        vm.stopPrank();
        uint256 buyback = carried < BUYBACK_BUDGET ? carried : BUYBACK_BUDGET;
        uint256 partner = carried - buyback < PARTNER_BUDGET ? carried - buyback : PARTNER_BUDGET;
        assertEq(policy.periodOf(2).buybackBudget, buyback, "only what period 1 carried in: its own surplus is spoken for");
        assertEq(policy.periodOf(2).partnerBudget, partner);

        // And each term on its own lowers what is available. Period 2 carries nothing: its rate was zero.
        vm.startPrank(budgeter);
        policy.closePeriod(2);
        assertEq(policy.carryPool(), 0);
        policy.setPolicy(3, type(uint256).max, 0, 0);
        policy.openPeriod(
            3,
            CapitalAllocationPolicy.PeriodInput({
                surplus: 1000e18,
                approvedCosts: 100e18,
                lossToRecover: 200e18,
                cashFloor: 300e18,
                evidenceHash: keccak256("mixed")
            })
        );
        vm.stopPrank();
        assertEq(policy.periodOf(3).buybackBudget, 400e18, "1000 - 100 - 200 - 300");
    }

    function test_BB04_OpeningGuards() public {
        _denied(stranger, address(policy), budgetRole, abi.encodeCall(policy.openPeriod, (9, _input())));

        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NoPolicy.selector, uint64(9)));
        policy.openPeriod(9, _input());

        vm.startPrank(budgeter);
        policy.closePeriod(1);
        policy.setPolicy(2, 1, 1, 0);
        vm.stopPrank();
        CapitalAllocationPolicy.PeriodInput memory noEvidence = _input();
        noEvidence.evidenceHash = bytes32(0);
        vm.prank(budgeter);
        vm.expectRevert(CapitalAllocationPolicy.MissingEvidence.selector);
        policy.openPeriod(2, noEvidence);

        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotInFuture.selector, uint64(1), uint64(1)));
        policy.openPeriod(1, _input());
    }

    function test_BB05_APauseKeepsTheBudgetAndCarryOverFollowsTheRuleFixedBeforehand() public {
        _buy(BuybackExecutor.Destination.Burn, 100_000e18);
        assertEq(policy.remaining(1, false), BUYBACK_BUDGET - 100_000e18);

        // A pause in the middle: nothing is spent, and nothing is lost either.
        vm.prank(guardian);
        buyback.setPaused(true);
        vm.prank(executor);
        vm.expectRevert(BuybackExecutor.Paused.selector);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1e18, 0);
        assertEq(policy.remaining(1, false), BUYBACK_BUDGET - 100_000e18, "the budget is untouched");

        uint256 unspent = (BUYBACK_BUDGET - 100_000e18) + PARTNER_BUDGET;
        vm.prank(budgeter);
        policy.closePeriod(1);
        assertEq(policy.periodOf(1).carriedOut, (unspent * CARRY_BPS) / BPS, "carried at the rate fixed first");
        assertEq(policy.carryPool(), (unspent * CARRY_BPS) / BPS);

        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.AlreadyClosed.selector, uint64(1)));
        policy.closePeriod(1);
    }

    function test_BB06_WhatIsCarriedInIsAvailableToTheNextPeriod() public {
        vm.prank(budgeter);
        policy.closePeriod(1);
        uint256 carried = policy.carryPool();
        assertGt(carried, 0);

        vm.startPrank(budgeter);
        policy.setPolicy(2, type(uint256).max, 0, 0);
        policy.openPeriod(2, _input());
        vm.stopPrank();
        assertEq(policy.periodOf(2).carriedIn, carried, "it arrived");
        assertEq(policy.periodOf(2).buybackBudget, AVAILABLE + carried, "and it is spendable");
        assertEq(policy.carryPool(), 0, "and the pool is empty again");
    }

    // ============ four destinations, four sets of books ============

    function test_BB07_ABurnLowersTheSupplyAndTheIssuanceCeilingWithIt() public {
        uint256 supplyBefore = pot.totalSupply();
        uint256 ceilingBefore = pot.maxSupplyEffective();
        uint256 headroomBefore = ceilingBefore - pot.completeSupply();

        _buy(BuybackExecutor.Destination.Burn, 100_000e18);
        uint256 burned = buyback.burnedTotal();
        assertGt(burned, 0);

        assertEq(pot.totalSupply(), supplyBefore - burned, "supply fell");
        assertEq(pot.maxSupplyEffective(), ceilingBefore - burned, "and the ceiling fell with it");
        assertEq(
            pot.maxSupplyEffective() - pot.completeSupply(),
            headroomBefore,
            "so issuance headroom did not grow by one atom"
        );
        assertEq(pot.balanceOf(address(buyback)), 0, "the executor keeps nothing");
    }

    function test_BB08_TheFourDestinationsAreFourSeparateTotals() public {
        _buy(BuybackExecutor.Destination.Burn, 50_000e18);
        _buy(BuybackExecutor.Destination.RewardRestock, 50_000e18);
        _buy(BuybackExecutor.Destination.Liquidity, 50_000e18);
        _buy(BuybackExecutor.Destination.PartnerDelivery, 50_000e18);

        assertEq(buyback.burnedTotal(), 50_000e18, "burned");
        assertEq(buyback.restockedTotal(), 50_000e18, "restocked");
        assertEq(buyback.liquidityTotal(), 50_000e18, "liquidity");
        assertEq(buyback.partnerDeliveredTotal(), 50_000e18, "delivered to partners");

        assertEq(pot.balanceOf(rewardReserve), 50_000e18, "the restock went to the reward reserve");
        assertEq(pot.balanceOf(liquidityVault), 50_000e18, "the liquidity allocation to the vault");
        assertEq(pot.balanceOf(partnerReserve), 50_000e18, "the partner delivery to the partner reserve");

        // Nothing merges them: only the burn is a burn.
        assertEq(
            buyback.burnedTotal(),
            GENESIS - pot.totalSupply(),
            "the burned figure is the only one that moved the supply"
        );
    }

    function test_BB09_APartnerPurchaseDrawsItsOwnPurseAndIsNeverABurn() public {
        uint256 buybackBefore = policy.remaining(1, false);
        _buy(BuybackExecutor.Destination.PartnerDelivery, 50_000e18);

        assertEq(policy.remaining(1, false), buybackBefore, "F_buyback is untouched");
        assertEq(policy.remaining(1, true), PARTNER_BUDGET - 50_000e18, "F_partnerPOT paid for it");
        assertEq(buyback.burnedTotal(), 0, "and it is not disclosed as a burn");
        assertEq(pot.totalSupply(), GENESIS, "the supply did not move");

        // The partner purse is its own ceiling too.
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(
                CapitalAllocationPolicy.OverBudget.selector, uint256(1e18), PARTNER_BUDGET - 50_000e18
            )
        );
        buyback.execute(1, BuybackExecutor.Destination.PartnerDelivery, IBuybackVenue(address(venue)), 1e18, 0);
    }

    // ============ the execution boundary ============

    function test_BB10_EveryLimitRefusesOnItsOwn() public {
        vm.prank(executor);
        vm.expectRevert(BuybackExecutor.NothingToBuy.selector);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 0, 0);

        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.BatchTooLarge.selector, MAX_BATCH + 1, MAX_BATCH));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), MAX_BATCH + 1, 0);

        // A stale observation.
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.warp(block.timestamp + MAX_PRICE_AGE + 1);
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(
                BuybackExecutor.PriceStale.selector, uint64(block.timestamp - MAX_PRICE_AGE - 1), MAX_PRICE_AGE
            )
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1e18, 0);

        // A book too thin to trade into.
        venue.setUpdatedAt(uint64(block.timestamp));
        venue.setDepth(MIN_DEPTH - 1);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.DepthTooThin.selector, MIN_DEPTH - 1, MIN_DEPTH));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1e18, 0);
        venue.setDepth(MIN_DEPTH);

        // More of the venue's own volume than the participation rate allows.
        venue.setPeriodVolume(100_000e18); // 10% of it is 10,000
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ParticipationExceeded.selector, 10_001e18, 10_000e18));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 10_001e18, 0);
        venue.setPeriodVolume(10_000_000e18);

        // A fill 3% worse than the reference, against a 2% cap.
        venue.setFillPrice(1.03e18);
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(
                BuybackExecutor.SlippageExceeded.selector, uint256(1.03e18), uint256(1e18), MAX_SLIPPAGE_BPS
            )
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);

        // Filling better than the reference is not slippage.
        venue.setFillPrice(0.5e18);
        _buy(BuybackExecutor.Destination.Burn, 1000e18);
        assertGt(buyback.burnedTotal(), 0);
    }

    function test_BB11_ParticipationIsMeasuredAcrossThePeriodNotPerTrade() public {
        venue.setPeriodVolume(1_000_000e18); // 10% is 100,000
        _buy(BuybackExecutor.Destination.Burn, 60_000e18);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ParticipationExceeded.selector, 110_000e18, 100_000e18));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 50_000e18, 0);

        // Splitting it smaller does not get round it; the period's total is what counts.
        _buy(BuybackExecutor.Destination.Burn, 40_000e18);
        assertEq(buyback.spentOnVenue(1, address(venue)), 100_000e18, "exactly at the cap, not past it");
    }

    function test_BB12_BudgetIsTheCeilingAndATradeIsRefusedRatherThanTruncated() public {
        // Three full batches take 300,000 — the whole buyback budget.
        _buy(BuybackExecutor.Destination.Burn, MAX_BATCH);
        _buy(BuybackExecutor.Destination.Burn, MAX_BATCH);
        _buy(BuybackExecutor.Destination.Burn, MAX_BATCH);
        assertEq(policy.remaining(1, false), 0);

        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.OverBudget.selector, uint256(1e18), uint256(0)));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1e18, 0);
    }

    // ============ the venue is not taken at its word ============

    function test_BB13_AVenueThatMisreportsIsRefused() public {
        venue.setOverstatePot(1e18);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(BuybackExecutor.VenueMisreported.selector, uint256(1001e18), uint256(1000e18))
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);
        venue.setOverstatePot(0);

        venue.setUnderstateSpend(1e18);
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(BuybackExecutor.VenueMisreported.selector, uint256(999e18), uint256(1000e18))
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);
    }

    function test_BB14_AnInternalFeeRebateIsRecordedToBeRemovedNotAdded() public {
        // Only a pool the protocol owns can hand its own fee back.
        venue.setRebate(7e18);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.VenueMisreported.selector, uint256(7e18), uint256(0)));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);

        venue.setProtocolOwned(true);
        _buy(BuybackExecutor.Destination.Burn, 1000e18);
        assertEq(buyback.internalFeeRebateTotal(), 7e18, "recorded, on its own line");
        // It is not revenue and it is not a buyback figure: nothing else moved because of it.
        assertEq(buyback.burnedTotal(), 1000e18, "the burn is the fill, not the fill plus the rebate");
    }

    // ============ the three absences ============

    function test_BB15_NoMintAndNoRouteToOne() public {
        assertEq(pot.issuanceController(), address(0), "nobody may mint yet");
        string[4] memory forbidden =
            ["mint(address,uint256)", "setIssuanceController(address)", "claimIssuance()", "commit(uint256)"];
        for (uint256 i = 0; i < forbidden.length; i++) {
            (bool ok,) = address(buyback).call(abi.encodeWithSignature(forbidden[i], address(buyback), uint256(1)));
            assertFalse(ok, string.concat("the executor answered ", forbidden[i]));
        }
        // And it cannot become the controller by asking the token either: only the token's admin may.
        vm.prank(address(buyback));
        vm.expectRevert(POTToken.NotAdmin.selector);
        pot.setIssuanceController(address(buyback));
    }

    function test_BB16_NoPriceFloorAnywhere() public {
        // The source forbids supporting a fixed price: no selector takes or stores a target price, so the
        // absence is the evidence.
        string[5] memory forbidden = [
            "setFloorPrice(uint256)",
            "setTargetPrice(uint256)",
            "supportPrice(uint256)",
            "defendFloor(uint256)",
            "floorPrice()"
        ];
        for (uint256 i = 0; i < forbidden.length; i++) {
            (bool ok,) = address(buyback).call(abi.encodeWithSignature(forbidden[i], uint256(1)));
            assertFalse(ok, string.concat("the executor answered ", forbidden[i]));
        }
        // The reference price never authorises anything: a rock-bottom reference still buys nothing extra,
        // it only makes the slippage test stricter.
        venue.setReferencePrice(1);
        venue.setFillPrice(1e18);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(
                BuybackExecutor.SlippageExceeded.selector, uint256(1e18), uint256(1), MAX_SLIPPAGE_BPS
            )
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);
    }

    function test_BB17_NoDrawOnAnyOfTheFiveDedicatedVaults() public {
        // Paying **into** the reward and partner reserves is what restocking and delivery mean; drawing
        // **from** one is what the source forbids, and there is no function here that could.
        string[4] memory forbidden = [
            "withdrawFrom(address,address,uint256)",
            "sweepReserve(address,uint256)",
            "pullFrom(address,uint256)",
            "rescue(address,address,uint256)"
        ];
        for (uint256 i = 0; i < forbidden.length; i++) {
            (bool ok,) =
                address(buyback).call(abi.encodeWithSignature(forbidden[i], rewardReserve, partnerReserve, uint256(1)));
            assertFalse(ok, string.concat("the executor answered ", forbidden[i]));
        }
        // It holds nothing it was not just handed, and nothing it holds can leave except to a destination.
        _buy(BuybackExecutor.Destination.RewardRestock, 1000e18);
        assertEq(pot.balanceOf(address(buyback)), 0, "it keeps no POT");
        assertEq(pot.allowance(rewardReserve, address(buyback)), 0, "and holds no allowance on a reserve");
        assertEq(pot.allowance(partnerReserve, address(buyback)), 0);
    }

    // ============ roles and configuration ============

    function test_BB18_RolesAndLimitsGuards() public {
        _denied(
            stranger,
            address(buyback),
            executorRole,
            abi.encodeCall(
                buyback.execute, (1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1e18, 0)
            )
        );
        _denied(
            stranger, address(buyback), buyback.DEFAULT_ADMIN_ROLE(), abi.encodeCall(buyback.setLimits, (_limits()))
        );
        _denied(stranger, address(policy), policyExecutorRole, abi.encodeCall(policy.draw, (1, false, 1)));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.NotAuthorized.selector, stranger));
        buyback.setPaused(true);

        BuybackExecutor.Limits memory bad = _limits();
        bad.maxBatch = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.maxPriceAge = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.maxSlippageBps = uint16(BPS) + 1;
        _limitsRefused(bad);
        bad = _limits();
        bad.maxParticipationBps = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.maxParticipationBps = uint16(BPS) + 1;
        _limitsRefused(bad);

        vm.prank(guardian);
        buyback.setPaused(true);
        vm.prank(timelock);
        buyback.setPaused(false);
        _buy(BuybackExecutor.Destination.Burn, 1000e18);
        assertGt(buyback.burnedTotal(), 0, "unpausing needs nothing else to change");
    }

    function _limitsRefused(BuybackExecutor.Limits memory bad) internal {
        vm.prank(timelock);
        vm.expectRevert(BuybackExecutor.InvalidConfig.selector);
        buyback.setLimits(bad);
    }

    function test_BB19_ConstructorGuards() public {
        IERC20 c = IERC20(address(cash));
        ERC20Burnable t = ERC20Burnable(address(pot));
        IPurchasedPotLedger l = IPurchasedPotLedger(address(ledger));
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(address(0), c, t, policy, l, rewardReserve, liquidityVault, partnerReserve);
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(timelock, IERC20(address(0)), t, policy, l, rewardReserve, liquidityVault, partnerReserve);
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(
            timelock, c, ERC20Burnable(address(0)), policy, l, rewardReserve, liquidityVault, partnerReserve
        );
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(
            timelock, c, t, CapitalAllocationPolicy(address(0)), l, rewardReserve, liquidityVault, partnerReserve
        );
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(
            timelock, c, t, policy, IPurchasedPotLedger(address(0)), rewardReserve, liquidityVault, partnerReserve
        );
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(timelock, c, t, policy, l, address(0), liquidityVault, partnerReserve);
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(timelock, c, t, policy, l, rewardReserve, address(0), partnerReserve);
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        new BuybackExecutor(timelock, c, t, policy, l, rewardReserve, liquidityVault, address(0));
    }

    function test_BB21_ThePolicyRefusesAZeroAdmin() public {
        vm.expectRevert(CapitalAllocationPolicy.ZeroAddress.selector);
        new CapitalAllocationPolicy(address(0));
    }

    function test_BB22_AFillThatDeliversNothingOrHasNoReferenceIsRefused() public {
        // A price so high that the batch buys nothing at all.
        venue.setFillPrice(1e40);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(BuybackExecutor.NoPotDelivered.selector);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);

        // No reference price is no trade: there is nothing to measure slippage against.
        venue.setFillPrice(1e18);
        venue.setReferencePrice(0);
        vm.prank(executor);
        vm.expectRevert(
            abi.encodeWithSelector(BuybackExecutor.SlippageExceeded.selector, uint256(0), uint256(0), MAX_SLIPPAGE_BPS)
        );
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);
    }

    function test_BB20_DrawingOnAPeriodThatIsNotOpen() public {
        vm.prank(budgeter);
        policy.closePeriod(1);
        vm.prank(address(buyback));
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotOpen.selector, uint64(1)));
        policy.draw(1, false, 1);

        vm.prank(address(buyback));
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotOpen.selector, uint64(7)));
        policy.draw(7, false, 1);

        vm.prank(budgeter);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.NotOpen.selector, uint64(7)));
        policy.closePeriod(7);

        assertEq(policy.remaining(1, false), 0, "a closed period has nothing remaining");
        assertEq(policy.remaining(7, true), 0, "and nor does one that never opened");
    }

    function test_BB23_OnlyAVenueTheTimelockNamedIsEverAsked() public {
        // A venue of the executor key's own choosing answers whatever suits it: a fresh reading, deep liquidity,
        // any volume, and a reference price at which one atom of POT is a "fair" fill for a whole batch.
        MockBuybackVenue hostile = new MockBuybackVenue(IERC20(address(cash)), IERC20(address(pot)));
        hostile.setPeriodVolume(type(uint128).max);
        hostile.setFillPrice(MAX_BATCH * 1e18);
        hostile.setReferencePrice(MAX_BATCH * 1e18);
        vm.prank(treasury);
        pot.transfer(address(hostile), 1);

        // What the list stops: named, that venue would have taken a whole batch of cash for one atom.
        uint256 snapshot = vm.snapshotState();
        vm.prank(timelock);
        buyback.setVenue(IBuybackVenue(address(hostile)), true);
        vm.prank(executor);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(hostile)), MAX_BATCH, 0);
        assertEq(cash.balanceOf(address(hostile)), MAX_BATCH, "every limit passed on the venue's own word");
        assertEq(buyback.burnedTotal(), 1, "for one atom");
        vm.revertToState(snapshot);

        // Not named, it is refused before it is asked anything, and nothing moves.
        uint256 cashBefore = cash.balanceOf(address(buyback));
        uint256 budgetBefore = policy.remaining(1, false);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.VenueNotApproved.selector, address(hostile)));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(hostile)), MAX_BATCH, 0);
        assertEq(cash.balanceOf(address(buyback)), cashBefore);
        assertEq(policy.remaining(1, false), budgetBefore, "no budget drawn");

        // Only the Timelock names a venue; neither the executor nor the guardian can.
        bytes32 admin = buyback.DEFAULT_ADMIN_ROLE();
        _denied(executor, address(buyback), admin, abi.encodeCall(buyback.setVenue, (IBuybackVenue(address(hostile)), true)));
        _denied(guardian, address(buyback), admin, abi.encodeCall(buyback.setVenue, (IBuybackVenue(address(hostile)), true)));
        vm.prank(timelock);
        vm.expectRevert(BuybackExecutor.ZeroAddress.selector);
        buyback.setVenue(IBuybackVenue(address(0)), true);

        // A venue taken back refuses the next batch; named again, it buys as before.
        vm.expectEmit(address(buyback));
        emit BuybackExecutor.VenueSet(address(venue), false);
        vm.prank(timelock);
        buyback.setVenue(IBuybackVenue(address(venue)), false);
        assertFalse(buyback.approvedVenue(address(venue)));
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.VenueNotApproved.selector, address(venue)));
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1000e18, 0);
        vm.prank(timelock);
        buyback.setVenue(IBuybackVenue(address(venue)), true);
        _buy(BuybackExecutor.Destination.Burn, 1000e18);
        assertGt(buyback.burnedTotal(), 0);
    }

    function test_BB24_OnePeriodAtATimeSoNoCarryIsOverwritten() public {
        // Period 1 is open (setUp). Period 2 may be decided in advance, but it cannot open over it.
        vm.startPrank(budgeter);
        policy.setPolicy(2, BUYBACK_BUDGET, PARTNER_BUDGET, CARRY_BPS);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.PreviousPeriodOpen.selector, uint64(1)));
        policy.openPeriod(2, _input());
        // Closed, period 1 hands its carry to period 2, which opens with it.
        policy.closePeriod(1);
        uint256 carried = policy.carryPool();
        assertGt(carried, 0);
        policy.openPeriod(2, _input());
        vm.stopPrank();
        assertEq(policy.periodOf(2).carriedIn, carried, "the carry arrived");
        assertEq(policy.carryPool(), 0);
        // And the same holds for the next one: a still-open period 2 keeps period 3 shut.
        vm.startPrank(budgeter);
        policy.setPolicy(3, BUYBACK_BUDGET, PARTNER_BUDGET, CARRY_BPS);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationPolicy.PreviousPeriodOpen.selector, uint64(2)));
        policy.openPeriod(3, _input());
        vm.stopPrank();
    }

    function test_BB25_POTBoughtForPartnersCountsAgainstTheMonthsRewardCommitmentCap() public {
        // V0.4 p20: bought POT consumes no reward inventory, and still counts toward the global monthly cap.
        uint64 month = ledger.EPOCHS().currentEpoch();
        _buy(BuybackExecutor.Destination.PartnerDelivery, 20_000e18);
        assertEq(ledger.monthlyRewardCommitted(month), 20_000e18, "counted where every reward commitment is");
        assertEq(ledger.purchasedPotCommitted(), 20_000e18);
        assertEq(ledger.bucketCommitted(0) + ledger.bucketCommitted(1) + ledger.bucketCommitted(2) + ledger.bucketCommitted(3), 0, "and no inventory bucket was touched");
        // Any other destination is not a reward commitment when it is bought.
        _buy(BuybackExecutor.Destination.Burn, 20_000e18);
        _buy(BuybackExecutor.Destination.RewardRestock, 20_000e18);
        _buy(BuybackExecutor.Destination.Liquidity, 20_000e18);
        assertEq(ledger.monthlyRewardCommitted(month), 20_000e18, "a burn, a restock or a pool allocation is not one");

        // A month with no room refuses the purchase whole: nothing bought, nothing drawn, nothing counted.
        uint256 room = ledger.monthlyCap(month) - ledger.monthlyRewardCommitted(month);
        vm.prank(address(buyback));
        ledger.commitPurchasedPot(room - 1_000e18);
        uint256 partnerBefore = policy.remaining(1, true);
        uint256 cashBefore = cash.balanceOf(address(buyback));
        uint256 reserveBefore = pot.balanceOf(partnerReserve);
        venue.setUpdatedAt(uint64(block.timestamp));
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.MonthlyCapExceeded.selector, month));
        buyback.execute(1, BuybackExecutor.Destination.PartnerDelivery, IBuybackVenue(address(venue)), 2_000e18, 0);
        assertEq(policy.remaining(1, true), partnerBefore);
        assertEq(cash.balanceOf(address(buyback)), cashBefore);
        assertEq(pot.balanceOf(partnerReserve), reserveBefore);
        // What fits still goes through, to the last atom of the cap.
        _buy(BuybackExecutor.Destination.PartnerDelivery, 1_000e18);
        assertEq(ledger.monthlyRewardCommitted(month), ledger.monthlyCap(month), "the month is exactly full");

        // A new month has room again: the cap is per month, and a claim never gives it back.
        vm.warp(block.timestamp + 30 days);
        uint64 next = ledger.EPOCHS().currentEpoch();
        assertEq(next, month + 1);
        _buy(BuybackExecutor.Destination.PartnerDelivery, 1_000e18);
        assertEq(ledger.monthlyRewardCommitted(next), 1_000e18);
    }
}
