// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {NAVRegistry} from "../../src/platform/NAVRegistry.sol";
import {IssuanceController} from "../../src/platform/IssuanceController.sol";
import {IReservations} from "../../src/platform/interfaces/IReservations.sol";
import {IEpochManager} from "../../src/platform/interfaces/IEpochManager.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";

contract MockReservations is IReservations {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    function reservedValue() external view returns (uint256) {
        return value;
    }
}

/// @dev K5-1 (P3-ISSUANCE-CONTRACT): V0.4 page 29. The only way new `$POT` comes into existence, and the
/// three things it will not do — lower the guard, give a month its allowance back, or reach a commitment
/// somebody already bought.
contract IssuanceControllerTest is Test {
    uint256 constant BPS = 10_000;
    uint256 constant SCALE = 1e18;
    uint256 constant CHALLENGE = 600;

    uint256 constant GENESIS = 8_000_000e18;
    uint256 constant MAX_SUPPLY = 10_000_000e18;
    uint256 constant ASSETS = 10_000_000e18;
    uint256 constant LIABILITIES = 2_000_000e18;
    uint256 constant NET = ASSETS - LIABILITIES; // 8,000,000 → b_before is exactly 1.0

    uint16 constant MONTHLY_CAP_BPS = 500; // 5% of 8,000,000 = 400,000
    uint16 constant REFERENCE_MULTIPLE_BPS = 13_000; // the source's 1.30
    uint16 constant FLOOR_MULTIPLE_BPS = 11_500; // the source's 1.15
    uint16 constant MAX_DISCOUNT_BPS = 800; // the source's 2–8% proposal
    uint64 constant OBSERVATION = 30 days;
    uint256 constant NAV_MAX_AGE = 30 days;
    uint256 constant GUARD = 0.9e18;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal bond = address(0xB04D);
    address internal treasury = address(0x7EA5);
    address internal buyer = address(0xB01);
    address internal stranger = address(0x5713);

    POTToken internal pot;
    NAVRegistry internal nav;
    MockReservations internal reservations;
    IssuanceController internal issuance;
    EpochManager internal epochs;

    bytes32 internal adminRole;
    bytes32 internal bondRole;
    bytes32 internal guardianRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(1_000_000);

        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, GENESIS);
        pot = new POTToken("Playpot", "POT", GENESIS, MAX_SUPPLY, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();

        nav = new NAVRegistry(timelock, guardian, CHALLENGE);
        vm.startPrank(timelock);
        nav.grantRole(nav.PUBLISHER_ROLE(), publisher);
        nav.grantRole(nav.CONFIRMER_ROLE(), confirmer);
        vm.stopPrank();
        _confirmNav(1, ASSETS, LIABILITIES);

        reservations = new MockReservations();
        // Month 1 is the thirty days from the start of the test; a commitment is charged to whichever month the
        // chain is in.
        epochs = new EpochManager(1_800_000_000, 30 days, 3);
        issuance = new IssuanceController(timelock, pot, nav, reservations, epochs);
        adminRole = issuance.DEFAULT_ADMIN_ROLE();
        bondRole = issuance.BOND_ROLE();
        guardianRole = issuance.GUARDIAN_ROLE();

        vm.startPrank(timelock);
        issuance.grantRole(bondRole, bond);
        issuance.grantRole(guardianRole, guardian);
        issuance.setLimits(_limits());
        issuance.initialiseGuard(GUARD);
        pot.setIssuanceController(address(issuance));
        vm.stopPrank();
    }

    // ============ helpers ============

    function _limits() internal pure returns (IssuanceController.Limits memory) {
        return IssuanceController.Limits({
            monthlyCapBps: MONTHLY_CAP_BPS,
            referenceMultipleBps: REFERENCE_MULTIPLE_BPS,
            floorMultipleBps: FLOOR_MULTIPLE_BPS,
            maxDiscountBps: MAX_DISCOUNT_BPS,
            minObservationWindow: OBSERVATION,
            navMaxAge: NAV_MAX_AGE
        });
    }

    function _confirmNav(uint256 id, uint256 assets, uint256 liabilities) internal {
        vm.roll(block.number + 100);
        vm.prank(publisher);
        nav.propose(
            NAVRegistry.SnapshotInput({
                expectedId: id,
                epochId: uint64(id),
                fromBlock: uint64(block.number) - 11,
                toBlock: uint64(block.number) - 1,
                externalAssets: assets,
                externalLiabilities: liabilities,
                completeSupply: GENESIS,
                inputsHash: keccak256(abi.encode("evidence", id)),
                algorithmVersion: keccak256("nav-calculator-v1")
            })
        );
        vm.warp(block.timestamp + CHALLENGE + 1);
        vm.prank(confirmer);
        nav.confirm(id);
    }

    function _input(uint256 assetsIn, uint256 commitments)
        internal
        view
        returns (IssuanceController.IssuanceInput memory)
    {
        return IssuanceController.IssuanceInput({
            eligibleExternalAssetsIn: assetsIn,
            additionalApprovedExternalAssetsOut: 0,
            newCommitments: commitments,
            beneficiary: buyer,
            referencePrice: 2e18, // comfortably above 1.30x b
            observationWindow: OBSERVATION,
            evidenceHash: keccak256("bond-evidence-v1")
        });
    }

    function _commit(uint256 assetsIn, uint256 commitments) internal returns (uint256 id) {
        vm.prank(bond);
        id = issuance.commit(_input(assetsIn, commitments));
    }

    function _denied(address caller, bytes32 role, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory returned) = address(issuance).call(data);
        assertFalse(ok, "the call was allowed when it should have been refused");
        assertEq(
            returned,
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role),
            "refused for the wrong reason"
        );
    }

    // ============ configuration ============

    function test_IC01_ConstructorAndLimitGuards() public {
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        new IssuanceController(address(0), pot, nav, reservations, epochs);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        new IssuanceController(timelock, POTToken(address(0)), nav, reservations, epochs);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        new IssuanceController(timelock, pot, NAVRegistry(address(0)), reservations, epochs);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        new IssuanceController(timelock, pot, nav, IReservations(address(0)), epochs);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        new IssuanceController(timelock, pot, nav, reservations, IEpochManager(address(0)));

        _denied(stranger, adminRole, abi.encodeCall(issuance.setLimits, (_limits())));

        IssuanceController.Limits memory bad = _limits();
        bad.monthlyCapBps = 0;
        _limitsRefused(bad);
        bad = _limits();
        bad.monthlyCapBps = uint16(BPS) + 1;
        _limitsRefused(bad);
        // A reference multiple at or below 1.0 would let a bond price at or under backing.
        bad = _limits();
        bad.referenceMultipleBps = uint16(BPS);
        _limitsRefused(bad);
        bad = _limits();
        bad.floorMultipleBps = uint16(BPS);
        _limitsRefused(bad);
        bad = _limits();
        bad.maxDiscountBps = uint16(BPS);
        _limitsRefused(bad);
        bad = _limits();
        bad.navMaxAge = 0;
        _limitsRefused(bad);
    }

    function _limitsRefused(IssuanceController.Limits memory bad) internal {
        vm.prank(timelock);
        vm.expectRevert(IssuanceController.InvalidConfig.selector);
        issuance.setLimits(bad);
    }

    function test_IC02_TheObservationWindowHasAFloorTheParametersCannotGoUnder() public {
        assertEq(issuance.MIN_OBSERVATION_WINDOW(), 30 days, "the source's thirty days");
        IssuanceController.Limits memory short = _limits();
        short.minObservationWindow = 30 days - 1;
        _limitsRefused(short);

        vm.prank(timelock);
        IssuanceController.Limits memory longer = _limits();
        longer.minObservationWindow = 60 days;
        issuance.setLimits(longer); // longer is fine; shorter is not
        (,,,, uint64 window,) = issuance.limits();
        assertEq(window, 60 days);
    }

    // ============ the guard has no way down ============

    function test_IC03_TheGuardIsSetOnceAndOnlyEverRises() public {
        assertEq(issuance.bGuard(), GUARD);
        assertTrue(issuance.guardSet());

        vm.prank(timelock);
        vm.expectRevert(IssuanceController.GuardAlreadySet.selector);
        issuance.initialiseGuard(GUARD * 2);

        _denied(stranger, adminRole, abi.encodeCall(issuance.raiseGuard, (GUARD * 2)));

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.GuardNotHigher.selector, GUARD, GUARD));
        issuance.raiseGuard(GUARD);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.GuardNotHigher.selector, GUARD - 1, GUARD));
        issuance.raiseGuard(GUARD - 1);

        vm.prank(timelock);
        issuance.raiseGuard(GUARD + 1);
        assertEq(issuance.bGuard(), GUARD + 1, "up is the only direction");
    }

    function test_IC04_NoSelectorLowersTheGuard() public {
        // The source forbids lowering the guard to widen a raise. Here that is a missing selector rather
        // than an instruction to an admin, so the ABI is the evidence.
        string[5] memory forbidden =
            ["lowerGuard(uint256)", "setGuard(uint256)", "setBGuard(uint256)", "reduceGuard(uint256)", "resetGuard()"];
        for (uint256 i = 0; i < forbidden.length; i++) {
            vm.prank(timelock);
            (bool ok,) = address(issuance).call(abi.encodeWithSignature(forbidden[i], uint256(1)));
            assertFalse(ok, string.concat("the controller answered ", forbidden[i]));
        }
        assertEq(issuance.bGuard(), GUARD, "and the guard did not move");
    }

    // ============ the atomic validation ============

    function test_IC05_ACommitmentPassesAndReportsBothBackings() public {
        uint256 before = issuance.backing(NET, GENESIS);
        assertEq(before, SCALE, "b_before is exactly 1.0 here");

        uint256 id = _commit(120_000e18, 100_000e18);
        IssuanceController.Commitment memory c = issuance.commitmentOf(id);
        assertEq(c.amount, 100_000e18);
        assertEq(c.minted, 0);
        assertEq(c.beneficiary, buyer);
        assertEq(c.monthId, 1);
        assertEq(pot.committedNotMinted(), 100_000e18, "the token reserved it");
        assertEq(pot.completeSupply(), GENESIS + 100_000e18, "and S_after is what the identity says");

        uint256 after_ = issuance.backing(NET + 120_000e18, GENESIS + 100_000e18);
        assertGt(after_, before, "120,000 of assets against 100,000 of supply improves backing");
    }

    function test_IC06_ACommitmentThatWorsensBackingIsLegalAndSaysSo() public {
        uint256 before = issuance.backing(NET, GENESIS);
        // 50,000 of assets against 100,000 of new supply: backing falls, but stays above the guard.
        uint256 after_ = issuance.backing(NET + 50_000e18, GENESIS + 100_000e18);
        assertLt(after_, before, "backing per POT falls");
        assertGt(after_, GUARD, "and still clears the guard");

        vm.expectEmit(true, true, true, true, address(issuance));
        emit IssuanceController.Committed(1, 1, buyer, 100_000e18, before, after_, false);
        _commit(50_000e18, 100_000e18);
    }

    function test_IC07_BackingBelowTheGuardIsRefused() public {
        // No assets at all against 1,000,000 of new supply takes backing under 0.9.
        vm.prank(timelock);
        IssuanceController.Limits memory wide = _limits();
        wide.monthlyCapBps = uint16(BPS); // so the month is not what stops it
        issuance.setLimits(wide);

        uint256 after_ = issuance.backing(NET, GENESIS + 1_000_000e18);
        assertLt(after_, GUARD);
        vm.prank(bond);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.BackingBelowGuard.selector, after_, GUARD));
        issuance.commit(_input(0, 1_000_000e18));
        assertEq(pot.committedNotMinted(), 0, "and nothing was reserved on the way to the refusal");
    }

    function test_IC08_TheSupplyCapIsTheTokensOwnRefusal() public {
        vm.prank(timelock);
        IssuanceController.Limits memory wide = _limits();
        wide.monthlyCapBps = uint16(BPS);
        issuance.setLimits(wide);

        // Enough assets that backing improves, and more commitments than the ceiling has room for.
        uint256 room = MAX_SUPPLY - GENESIS;
        vm.prank(bond);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, room + 1, room));
        issuance.commit(_input(5_000_000e18, room + 1));
    }

    // ============ the month never gets its allowance back ============

    function test_IC09_TheMonthlyCapIsChargedAndNeverReset() public {
        uint256 cap = (GENESIS * MONTHLY_CAP_BPS) / BPS;
        uint256 first = _commit(400_000e18, 300_000e18);
        assertEq(issuance.monthCommitted(1), 300_000e18);
        assertEq(issuance.monthlyCap(1), cap, "the cap is a share of the month's opening supply");
        assertEq(issuance.monthOpeningSupply(1), GENESIS, "fixed the first time the month issued");

        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.MonthlyCapExceeded.selector, uint64(1), cap + 1e18, cap)
        );
        issuance.commit(_input(200_000e18, 100_000e18 + 1e18));

        // Minting the whole commitment does not give the month anything back.
        vm.prank(bond);
        issuance.mintTo(first, buyer, 300_000e18);
        assertEq(issuance.monthCommitted(1), 300_000e18, "a mint is not a refund of the allowance");
        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.MonthlyCapExceeded.selector, uint64(1), cap + 1e18, cap)
        );
        issuance.commit(_input(200_000e18, 100_000e18 + 1e18));

        // A new month gets its own allowance, measured on the supply it opens with.
        uint256 second = _commitIn(2, 200_000e18, 100_000e18);
        assertEq(issuance.monthCommitted(2), 100_000e18);
        assertEq(issuance.monthOpeningSupply(2), GENESIS + 300_000e18, "the month opens where the supply is");
        assertGt(second, first);
    }

    /// @dev Moves the chain into `monthId` and commits there: the month is the calendar's, not an argument.
    function _commitIn(uint64 monthId, uint256 assetsIn, uint256 commitments) internal returns (uint256 id) {
        if (epochs.currentEpoch() != monthId) vm.warp(epochs.epochStart(monthId));
        vm.prank(bond);
        id = issuance.commit(_input(assetsIn, commitments));
    }

    /// @dev With the month an argument, a buyer who found a month's allowance spent could have named a fresh month
    /// and been given a new allowance, as many times as it liked. The month is now taken from the calendar.
    function test_IC22_TheMonthIsTheCalendarsNotTheCallers() public {
        uint256 cap = (GENESIS * MONTHLY_CAP_BPS) / BPS;
        _commit(500_000e18, cap);
        assertEq(issuance.monthCommitted(1), cap, "month 1 is spent");
        // Still month 1 on the calendar: nothing else can be committed, whoever asks and however.
        vm.prank(bond);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.MonthlyCapExceeded.selector, uint64(1), cap + 1, cap));
        issuance.commit(_input(10e18, 1));
        assertEq(issuance.monthCommitted(2), 0, "no other month was opened on the side");
        // Before the calendar starts there is no month to charge.
        EpochManager later = new EpochManager(block.timestamp + 1 days, 30 days, 3);
        IssuanceController early = new IssuanceController(timelock, pot, nav, reservations, later);
        // Configured like the real one, so the calendar is the only thing that can refuse.
        vm.startPrank(timelock);
        early.grantRole(bondRole, bond);
        early.setLimits(_limits());
        early.initialiseGuard(GUARD);
        vm.stopPrank();
        vm.prank(bond);
        vm.expectRevert(IssuanceController.BeforeCalendar.selector);
        early.commit(_input(10e18, 1));
    }

    /// @dev The month's allowance is a share of **complete** supply, not of what has been minted. Opening a
    /// month while an earlier commitment is still unminted is the only state where the two differ, and if
    /// the wrong one were used the allowance would be sized off a supply figure that ignores what has
    /// already been promised.
    function test_IC09b_AMonthOpensOnCompleteSupplyNotOnWhatHasBeenMinted() public {
        _commit(400_000e18, 300_000e18); // committed, deliberately never minted
        assertEq(pot.totalSupply(), GENESIS, "nothing has been minted");
        assertEq(pot.completeSupply(), GENESIS + 300_000e18, "but 300,000 has been promised");

        _commitIn(2, 200_000e18, 100_000e18);
        assertEq(
            issuance.monthOpeningSupply(2),
            GENESIS + 300_000e18,
            "the month opened on what is promised, not on what exists"
        );
        assertEq(
            issuance.monthlyCap(2),
            ((GENESIS + 300_000e18) * MONTHLY_CAP_BPS) / BPS,
            "so its allowance counts the outstanding commitment too"
        );
    }

    function test_IC10_AReleaseFreesTheTokenButNotTheMonth() public {
        uint256 id = _commit(400_000e18, 300_000e18);
        assertEq(pot.committedNotMinted(), 300_000e18);

        vm.prank(guardian);
        issuance.releaseCommitment(id);
        assertEq(pot.committedNotMinted(), 0, "the supply genuinely never existed, so the token's room returns");
        assertEq(pot.completeSupply(), GENESIS, "and the complete supply is back where it was");
        assertEq(issuance.monthCommitted(1), 300_000e18, "but the month's allowance is spent for good");

        uint256 cap = (GENESIS * MONTHLY_CAP_BPS) / BPS;
        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.MonthlyCapExceeded.selector, uint64(1), cap + 1e18, cap)
        );
        issuance.commit(_input(200_000e18, 100_000e18 + 1e18));

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.CommitmentReleased.selector, id));
        issuance.releaseCommitment(id);
    }

    function test_IC11_MintingLeavesTheCompleteSupplyWhereItWas() public {
        uint256 id = _commit(400_000e18, 300_000e18);
        uint256 complete = pot.completeSupply();
        uint256 total = pot.totalSupply();

        vm.prank(bond);
        issuance.mintTo(id, buyer, 120_000e18);
        assertEq(pot.totalSupply(), total + 120_000e18, "minted supply exists now");
        assertEq(pot.committedNotMinted(), 180_000e18, "and the commitment shrank by the same");
        assertEq(pot.completeSupply(), complete, "so the complete supply did not move by one atom");
        assertEq(pot.balanceOf(buyer), 120_000e18);
        assertEq(issuance.commitmentOf(id).minted, 120_000e18);
    }

    function test_IC12_MintBounds() public {
        uint256 id = _commit(400_000e18, 300_000e18);
        vm.prank(bond);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.UnknownCommitment.selector, uint256(99)));
        issuance.mintTo(99, buyer, 1);
        vm.prank(bond);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        issuance.mintTo(id, address(0), 1);
        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(
                IssuanceController.MoreThanCommitted.selector, uint256(300_001e18), uint256(300_000e18)
            )
        );
        issuance.mintTo(id, buyer, 300_001e18);
        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.MoreThanCommitted.selector, uint256(0), uint256(300_000e18))
        );
        issuance.mintTo(id, buyer, 0);

        vm.prank(bond);
        issuance.mintTo(id, buyer, 300_000e18);
        vm.prank(guardian);
        issuance.releaseCommitment(id);
        vm.prank(bond);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.CommitmentReleased.selector, id));
        issuance.mintTo(id, buyer, 1);
    }

    // ============ the quote baseline ============

    function test_IC13_TheReferenceAndTheFloor() public {
        uint256 b = issuance.backing(NET, GENESIS); // 1.0
        assertTrue(issuance.referenceOk((b * REFERENCE_MULTIPLE_BPS) / BPS, b), "exactly 1.30x b passes");
        assertFalse(issuance.referenceOk((b * REFERENCE_MULTIPLE_BPS) / BPS - 1, b), "a wei under does not");

        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.ReferenceTooLow.selector, uint256(1e18), (b * 13_000) / BPS)
        );
        IssuanceController.IssuanceInput memory low = _input(120_000e18, 100_000e18);
        low.referencePrice = 1e18;
        issuance.commit(low);

        // The floor is the larger of the two, which is the point: a deep discount cannot sell under backing.
        uint256 quoted = 2e18;
        assertEq(issuance.bondFloor(quoted, 0, b), quoted, "no discount, so the reference wins");
        assertEq(issuance.bondFloor(quoted, 800, b), (quoted * 9_200) / BPS, "8% off is still above 1.15x b");
        // A reference close to backing makes the backing multiple bind instead.
        assertEq(issuance.bondFloor((b * 116) / 100, 800, b), (b * FLOOR_MULTIPLE_BPS) / BPS, "the floor binds");

        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.DiscountTooDeep.selector, uint16(801), MAX_DISCOUNT_BPS)
        );
        issuance.bondFloor(quoted, 801, b);
    }

    function test_IC14_AnObservationWindowTooShortIsRefused() public {
        IssuanceController.IssuanceInput memory brief = _input(120_000e18, 100_000e18);
        brief.observationWindow = OBSERVATION - 1;
        vm.prank(bond);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.ObservationTooShort.selector, OBSERVATION - 1, OBSERVATION)
        );
        issuance.commit(brief);
    }

    // ============ a pause never reaches a commitment already made ============

    function test_IC15_APauseStopsNewIssuanceAndNothingElse() public {
        uint256 id = _commit(400_000e18, 300_000e18);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.NotAuthorized.selector, stranger));
        issuance.setIssuingPaused(true);

        vm.prank(guardian);
        issuance.setIssuingPaused(true);
        vm.prank(bond);
        vm.expectRevert(IssuanceController.IssuingPaused.selector);
        issuance.commit(_input(1e18, 1e18));

        // Everything a holder depends on still works.
        vm.prank(bond);
        issuance.mintTo(id, buyer, 100_000e18);
        assertEq(pot.balanceOf(buyer), 100_000e18, "vesting is not a lever");
        vm.prank(timelock);
        issuance.releaseCommitment(id);
        assertEq(pot.committedNotMinted(), 0);

        vm.prank(timelock);
        issuance.setIssuingPaused(false);
        _commit(200_000e18, 50_000e18);
    }

    function test_IC16_AStaleNAVStopsNewIssuanceAndLeavesHistoryAlone() public {
        uint256 id = _commit(400_000e18, 300_000e18);

        vm.warp(block.timestamp + NAV_MAX_AGE + 1);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        issuance.base();
        vm.prank(bond);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        issuance.commit(_input(1e18, 1e18));

        // The commitment somebody already bought is untouched by the valuation going stale.
        vm.prank(bond);
        issuance.mintTo(id, buyer, 300_000e18);
        assertEq(pot.balanceOf(buyer), 300_000e18);

        _confirmNav(2, ASSETS, LIABILITIES);
        _commitIn(2, 200_000e18, 100_000e18);
    }

    // ============ roles and the single entry ============

    function test_IC17_OnlyTheBondRoleIssues() public {
        _denied(stranger, bondRole, abi.encodeCall(issuance.commit, (_input(1e18, 1e18))));
        uint256 id = _commit(400_000e18, 300_000e18);
        _denied(stranger, bondRole, abi.encodeCall(issuance.mintTo, (id, buyer, 1)));
        _denied(guardian, bondRole, abi.encodeCall(issuance.commit, (_input(1e18, 1e18))));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.NotAuthorized.selector, stranger));
        issuance.releaseCommitment(id);

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.UnknownCommitment.selector, uint256(404)));
        issuance.releaseCommitment(404);
    }

    function test_IC18_TheTokenNamesOneControllerOnceAndThisIsIt() public {
        assertEq(pot.issuanceController(), address(issuance));
        vm.prank(timelock);
        vm.expectRevert(POTToken.IssuanceControllerAlreadySet.selector);
        pot.setIssuanceController(stranger);

        // And nobody but this controller can reach the token's supply, whatever role they hold here.
        vm.prank(bond);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        pot.mint(buyer, 1);
        vm.prank(timelock);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        pot.commit(1);
    }

    function test_IC19_InputGuards() public {
        vm.prank(bond);
        vm.expectRevert(IssuanceController.NothingCommitted.selector);
        issuance.commit(_input(1e18, 0));

        IssuanceController.IssuanceInput memory noBeneficiary = _input(1e18, 1e18);
        noBeneficiary.beneficiary = address(0);
        vm.prank(bond);
        vm.expectRevert(IssuanceController.ZeroAddress.selector);
        issuance.commit(noBeneficiary);

        IssuanceController.IssuanceInput memory noEvidence = _input(1e18, 1e18);
        noEvidence.evidenceHash = bytes32(0);
        vm.prank(bond);
        vm.expectRevert(IssuanceController.MissingEvidence.selector);
        issuance.commit(noEvidence);

        vm.expectRevert(IssuanceController.NoSupply.selector);
        issuance.backing(1e18, 0);
    }

    function test_IC20_AnUninitialisedGuardIssuesNothing() public {
        IssuanceController fresh = new IssuanceController(timelock, pot, nav, reservations, epochs);
        vm.startPrank(timelock);
        fresh.grantRole(fresh.BOND_ROLE(), bond);
        fresh.setLimits(_limits());
        vm.stopPrank();

        vm.prank(bond);
        vm.expectRevert(IssuanceController.GuardNotSet.selector);
        fresh.commit(_input(1e18, 1e18));
        vm.prank(timelock);
        vm.expectRevert(IssuanceController.GuardNotSet.selector);
        fresh.raiseGuard(1);
        vm.prank(timelock);
        vm.expectRevert(IssuanceController.InvalidConfig.selector);
        fresh.initialiseGuard(0);
    }

    function test_IC21_ApprovedUsesComeOffTheAssetsAndReservationsComeOffTheBase() public {
        assertEq(issuance.base(), NET, "nothing reserved yet");
        reservations.set(1_000_000e18);
        assertEq(issuance.base(), NET - 1_000_000e18, "a reservation lowers what is available at once");
        reservations.set(NET + 1);
        assertEq(issuance.base(), 0, "and more than there is floors at zero, rather than underflowing");
        reservations.set(0);

        // `additionalApprovedExternalAssetsOut` comes off the assets a bond brings.
        IssuanceController.IssuanceInput memory withOut = _input(400_000e18, 100_000e18);
        withOut.additionalApprovedExternalAssetsOut = 300_000e18;
        uint256 expected = issuance.backing(NET + 400_000e18 - 300_000e18, GENESIS + 100_000e18);
        vm.expectEmit(true, true, true, true, address(issuance));
        emit IssuanceController.Committed(1, 1, buyer, 100_000e18, SCALE, expected, expected >= SCALE);
        vm.prank(bond);
        issuance.commit(withOut);
    }
}
