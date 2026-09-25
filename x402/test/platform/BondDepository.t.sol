// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {NAVRegistry} from "../../src/platform/NAVRegistry.sol";
import {IssuanceController} from "../../src/platform/IssuanceController.sol";
import {BondDepository} from "../../src/platform/BondDepository.sol";
import {IReservations} from "../../src/platform/interfaces/IReservations.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract BondReservations is IReservations {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    function reservedValue() external view returns (uint256) {
        return value;
    }
}

/// @dev K5-2 (P3-BOND-CONTRACT): V0.4 page 29. The asset lands, the commitment is reserved and the position
/// is created in one call, or none of it happens. And a bond is not Seat principal until it is both minted
/// and vested, which is the sentence the whole thing turns on.
contract BondDepositoryTest is Test {
    uint256 constant BPS = 10_000;
    uint256 constant SCALE = 1e18;
    uint256 constant CHALLENGE = 600;

    uint256 constant GENESIS = 8_000_000e18;
    uint256 constant MAX_SUPPLY = 10_000_000e18;
    uint256 constant ASSETS = 10_000_000e18;
    uint256 constant LIABILITIES = 2_000_000e18;
    uint256 constant NET = ASSETS - LIABILITIES; // b_before is exactly 1.0

    uint16 constant MONTHLY_CAP_BPS = 500;
    uint16 constant REFERENCE_MULTIPLE_BPS = 13_000;
    uint16 constant FLOOR_MULTIPLE_BPS = 11_500;
    uint16 constant MAX_DISCOUNT_BPS = 800;
    uint64 constant OBSERVATION = 30 days;
    uint256 constant NAV_MAX_AGE = 30 days;
    uint256 constant GUARD = 0.9e18;

    uint8 constant ASSET_DECIMALS = 6;
    uint256 constant ASSET_UNIT = 1e6;
    uint16 constant DISCOUNT_BPS = 500; // 5%, inside the source's 2-8% proposal
    uint64 constant VESTING = 14 days; // inside the source's 7-30 day proposal
    uint256 constant CAPACITY = 300_000e18;
    uint256 constant REFERENCE = 2e18; // well above 1.30 x b
    uint256 constant ASSET_PRICE = 1e18; // one accounting unit per whole bond asset

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal programmer = address(0x9209);
    address internal quoter = address(0x9074);
    address internal custody = address(0xC057);
    address internal treasury = address(0x7EA5);
    address internal buyer = address(0xB01);
    address internal poker = address(0xB0CE);
    address internal stranger = address(0x5713);

    MockERC20 internal usd;
    POTToken internal pot;
    NAVRegistry internal nav;
    BondReservations internal reservations;
    IssuanceController internal issuance;
    BondDepository internal bonds;

    bytes32 internal adminRole;
    bytes32 internal programRole;
    bytes32 internal quoterRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(1_000_000);
        usd = new MockERC20("USD", "USD", ASSET_DECIMALS);

        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, GENESIS);
        pot = new POTToken("Playpot", "POT", GENESIS, MAX_SUPPLY, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();

        nav = new NAVRegistry(timelock, guardian, CHALLENGE);
        vm.startPrank(timelock);
        nav.grantRole(nav.PUBLISHER_ROLE(), publisher);
        nav.grantRole(nav.CONFIRMER_ROLE(), confirmer);
        vm.stopPrank();
        _confirmNav(1);

        reservations = new BondReservations();
        issuance = new IssuanceController(timelock, pot, nav, reservations, new EpochManager(1_800_000_000, 30 days, 3));
        bonds = new BondDepository(timelock, pot, issuance, custody);

        adminRole = bonds.DEFAULT_ADMIN_ROLE();
        programRole = bonds.PROGRAM_ROLE();
        quoterRole = bonds.QUOTER_ROLE();

        vm.startPrank(timelock);
        issuance.setLimits(
            IssuanceController.Limits({
                monthlyCapBps: MONTHLY_CAP_BPS,
                referenceMultipleBps: REFERENCE_MULTIPLE_BPS,
                floorMultipleBps: FLOOR_MULTIPLE_BPS,
                maxDiscountBps: MAX_DISCOUNT_BPS,
                minObservationWindow: OBSERVATION,
                navMaxAge: NAV_MAX_AGE
            })
        );
        issuance.initialiseGuard(GUARD);
        issuance.grantRole(issuance.BOND_ROLE(), address(bonds));
        issuance.grantRole(issuance.GUARDIAN_ROLE(), guardian);
        pot.setIssuanceController(address(issuance));
        bonds.grantRole(programRole, programmer);
        bonds.grantRole(quoterRole, quoter);
        bonds.grantRole(bonds.GUARDIAN_ROLE(), guardian);
        vm.stopPrank();

        _openProgram();
        _setQuote(REFERENCE, ASSET_PRICE, uint64(block.timestamp + 365 days));
        usd.mint(buyer, 1_000_000 * ASSET_UNIT);
        vm.prank(buyer);
        usd.approve(address(bonds), type(uint256).max);
    }

    // ============ helpers ============

    function _confirmNav(uint256 id) internal {
        vm.roll(block.number + 100);
        vm.prank(publisher);
        nav.propose(
            NAVRegistry.SnapshotInput({
                expectedId: id,
                epochId: uint64(id),
                fromBlock: uint64(block.number) - 11,
                toBlock: uint64(block.number) - 1,
                externalAssets: ASSETS,
                externalLiabilities: LIABILITIES,
                completeSupply: GENESIS,
                inputsHash: keccak256(abi.encode("evidence", id)),
                algorithmVersion: keccak256("nav-calculator-v1")
            })
        );
        vm.warp(block.timestamp + CHALLENGE + 1);
        vm.prank(confirmer);
        nav.confirm(id);
    }

    function _openProgram() internal returns (uint64 id) {
        vm.prank(programmer);
        id = bonds.openProgram(
            IERC20(address(usd)),
            ASSET_DECIMALS,
            DISCOUNT_BPS,
            VESTING,
            CAPACITY,
            uint64(block.timestamp),
            uint64(block.timestamp + 365 days)
        );
    }

    function _quote(uint256 quoted, uint256 assetPrice, uint64 expiresAt, bytes32 evidence)
        internal
        pure
        returns (BondDepository.Quote memory)
    {
        return BondDepository.Quote({
            referencePrice: quoted,
            assetPrice: assetPrice,
            observationWindow: OBSERVATION,
            expiresAt: expiresAt,
            evidenceHash: evidence
        });
    }

    function _setQuote(uint256 quoted, uint256 assetPrice, uint64 expiresAt) internal {
        vm.prank(quoter);
        bonds.setQuote(
            1,
            BondDepository.Quote({
                referencePrice: quoted,
                assetPrice: assetPrice,
                observationWindow: OBSERVATION,
                expiresAt: expiresAt,
                evidenceHash: keccak256("quote-evidence-v1")
            })
        );
    }

    function _buy(uint256 assetAmount) internal returns (uint256 id) {
        vm.prank(buyer);
        id = bonds.purchase(1, assetAmount, 0);
    }

    function _expectedPotFor(uint64 programId, uint256 assetAmount) internal view returns (uint256) {
        uint256 b = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 price = issuance.bondFloor(REFERENCE, bonds.programOf(programId).discountBps, b);
        uint256 valueIn = (assetAmount * ASSET_PRICE) / (10 ** ASSET_DECIMALS);
        return (valueIn * SCALE) / price;
    }

    function _expectedPot(uint256 assetAmount) internal view returns (uint256) {
        uint256 b = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 price = issuance.bondFloor(REFERENCE, DISCOUNT_BPS, b);
        uint256 valueIn = (assetAmount * ASSET_PRICE) / (10 ** ASSET_DECIMALS);
        return (valueIn * SCALE) / price;
    }

    function _denied(address caller, bytes32 role, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory returned) = address(bonds).call(data);
        assertFalse(ok, "the call was allowed when it should have been refused");
        assertEq(
            returned,
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role),
            "refused for the wrong reason"
        );
    }

    // ============ one transaction, or none of it ============

    function test_BD01_APurchaseLandsTheAssetReservesTheCommitmentAndCreatesThePosition() public {
        uint256 amount = 100_000 * ASSET_UNIT;
        uint256 expected = _expectedPot(amount);
        uint256 id = _buy(amount);

        assertEq(usd.balanceOf(custody), amount, "the asset landed in custody");
        assertEq(usd.balanceOf(address(bonds)), 0, "and the depository kept none of it");
        assertEq(pot.committedNotMinted(), expected, "the commitment was reserved");

        BondDepository.Position memory p = bonds.positionOf(id);
        assertEq(p.owner, buyer);
        assertEq(p.assetIn, amount);
        assertEq(p.potCommitted, expected);
        assertEq(p.start, uint64(block.timestamp));
        assertEq(p.end, uint64(block.timestamp) + VESTING);
        assertEq(bonds.programOf(1).sold, expected, "and the program's capacity fell by it");
        assertEq(issuance.commitmentOf(p.commitmentId).amount, expected, "the issuance controller agrees");
    }

    function test_BD02_ARefusalFromTheIssuanceControllerTakesTheAssetTransferWithIt() public {
        uint256 before = usd.balanceOf(buyer);

        // 1. The issuance controller is paused.
        vm.prank(guardian);
        issuance.setIssuingPaused(true);
        vm.prank(buyer);
        vm.expectRevert(IssuanceController.IssuingPaused.selector);
        bonds.purchase(1, 100_000 * ASSET_UNIT, 0);
        assertEq(usd.balanceOf(buyer), before, "the buyer's balance is exactly what it was");
        assertEq(usd.balanceOf(custody), 0, "and nothing reached custody");
        vm.prank(guardian);
        issuance.setIssuingPaused(false);

        // 2. The NAV is stale.
        vm.warp(block.timestamp + NAV_MAX_AGE + 1);
        vm.prank(buyer);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        bonds.purchase(1, 100_000 * ASSET_UNIT, 0);
        assertEq(usd.balanceOf(buyer), before, "still untouched");
        _confirmNav(2);
        _setQuote(REFERENCE, ASSET_PRICE, uint64(block.timestamp + 365 days));

        // 3. The month's allowance is spent. A program wide enough that its own capacity is not what stops
        // it, so the refusal comes from the issuance controller rather than from here.
        vm.prank(programmer);
        uint64 wide = bonds.openProgram(
            IERC20(address(usd)),
            ASSET_DECIMALS,
            DISCOUNT_BPS,
            VESTING,
            2_000_000e18,
            uint64(block.timestamp),
            uint64(block.timestamp + 365 days)
        );
        vm.prank(quoter);
        bonds.setQuote(
            wide,
            BondDepository.Quote({
                referencePrice: REFERENCE,
                assetPrice: ASSET_PRICE,
                observationWindow: OBSERVATION,
                expiresAt: uint64(block.timestamp + 365 days),
                evidenceHash: keccak256("wide")
            })
        );

        uint256 cap = (GENESIS * MONTHLY_CAP_BPS) / BPS;
        uint256 big = 800_000 * ASSET_UNIT;
        // Computed **before** the prank: in forge 1.8 an external call between a prank and its target
        // consumes the prank, and the purchase would then be made by this test contract.
        uint256 wouldBe = _expectedPotFor(wide, big);
        assertGt(wouldBe, cap, "the trade is genuinely past the month, not past the program");
        // The month charged is the one the chain is in, whatever the buyer might have wanted.
        uint64 month = issuance.EPOCHS().currentEpoch();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(IssuanceController.MonthlyCapExceeded.selector, month, wouldBe, cap));
        bonds.purchase(wide, big, 0);
        assertEq(usd.balanceOf(buyer), before, "and still untouched");
        assertEq(pot.committedNotMinted(), 0, "with nothing reserved anywhere");
        assertEq(bonds.positionCount(), 0, "and no position created");
    }

    // ============ a bond is not Seat principal until it is minted and vested ============

    function test_BD03_BeforeAClaimTheBuyerHoldsNothing() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);
        assertEq(pot.balanceOf(buyer), 0, "a commitment is not a balance");
        assertEq(bonds.vestedOf(id), 0, "and nothing has vested at the instant of purchase");
        assertGt(pot.committedNotMinted(), 0, "though the supply is promised");

        vm.expectRevert(abi.encodeWithSelector(BondDepository.NothingVested.selector, id));
        bonds.claim(id);
    }

    function test_BD04_VestingIsLinearAndEndsExactlyAtTheCommitment() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);
        uint256 committed = bonds.positionOf(id).potCommitted;
        uint64 start = bonds.positionOf(id).start;

        vm.warp(start + VESTING / 4);
        assertEq(bonds.vestedOf(id), committed / 4, "a quarter of the way is a quarter of the way");
        vm.warp(start + VESTING / 2);
        assertEq(bonds.vestedOf(id), committed / 2);
        vm.warp(start + VESTING);
        assertEq(bonds.vestedOf(id), committed, "and it ends exactly at the commitment");
        vm.warp(start + VESTING * 10);
        assertEq(bonds.vestedOf(id), committed, "and never goes past it");
    }

    function test_BD05_ClaimingPaysTheOwnerWhoeverTriggersIt() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);
        uint256 committed = bonds.positionOf(id).potCommitted;
        uint64 start = bonds.positionOf(id).start;

        vm.warp(start + VESTING / 2);
        assertEq(bonds.claimableOf(id), committed / 2, "half the way is half claimable");
        vm.prank(poker);
        uint256 first = bonds.claim(id);
        assertEq(bonds.claimableOf(id), 0, "and nothing is claimable twice");
        assertEq(first, committed / 2);
        assertEq(pot.balanceOf(buyer), committed / 2, "a stranger's push pays the owner, not the stranger");
        assertEq(pot.balanceOf(poker), 0);

        vm.warp(start + VESTING);
        assertEq(bonds.claimableOf(id), committed - first, "the rest is claimable at the end");
        vm.prank(buyer);
        uint256 second = bonds.claim(id);
        assertEq(first + second, committed, "the two claims add up to the commitment, exactly");
        assertEq(pot.balanceOf(buyer), committed);
        assertEq(pot.committedNotMinted(), 0, "and the commitment is fully minted");

        vm.expectRevert(abi.encodeWithSelector(BondDepository.NothingVested.selector, id));
        bonds.claim(id);
    }

    function test_BD06_EveryAtomAPondDeliversIsMintedByTheIssuanceController() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);
        uint256 committed = bonds.positionOf(id).potCommitted;
        uint256 totalBefore = pot.totalSupply();

        vm.warp(block.timestamp + VESTING);
        bonds.claim(id);
        assertEq(pot.totalSupply(), totalBefore + committed, "the supply grew by the claim");
        assertEq(
            issuance.commitmentOf(bonds.positionOf(id).commitmentId).minted,
            committed,
            "and the issuance controller booked every atom of it"
        );
        // The depository itself can mint nothing: it goes through the controller like everything else.
        vm.prank(address(bonds));
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        pot.mint(buyer, 1);
    }

    // ============ the price ============

    function test_BD07_ThePriceIsTheIssuanceControllersFloor() public {
        uint256 amount = 50_000 * ASSET_UNIT;
        uint256 b = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 floor = issuance.bondFloor(REFERENCE, DISCOUNT_BPS, b);
        assertEq(floor, (REFERENCE * (BPS - DISCOUNT_BPS)) / BPS, "5% off a 2.0 reference beats 1.15 x b here");

        uint256 id = _buy(amount);
        uint256 valueIn = (amount * ASSET_PRICE) / (10 ** ASSET_DECIMALS);
        assertEq(bonds.positionOf(id).potCommitted, (valueIn * SCALE) / floor, "potOut is valueIn over the floor");
    }

    /// @dev With the source's own two inherited baselines the backing floor **cannot bind**: a reference of
    /// at least 1.30x b, discounted by at most 8%, is 1.196x b, which is already above 1.15x b. That is worth
    /// stating rather than working around — the floor is a second line of defence against a *different*
    /// discount cap, not a constraint that does anything at the numbers the source proposes.
    function test_BD08_TheBackingFloorBindsOnlyWhenTheDiscountCapIsDeeperThanTheSourceProposes() public {
        uint256 b = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 leanest = (b * REFERENCE_MULTIPLE_BPS) / BPS; // the lowest reference the controller accepts
        assertGt(
            (leanest * (BPS - MAX_DISCOUNT_BPS)) / BPS,
            (b * FLOOR_MULTIPLE_BPS) / BPS,
            "at 1.30x and 8% the discounted price already clears 1.15x b, so the floor never binds"
        );

        // Widen the discount cap past the point where it can, and the floor is what stops it.
        vm.prank(timelock);
        issuance.setLimits(
            IssuanceController.Limits({
                monthlyCapBps: MONTHLY_CAP_BPS,
                referenceMultipleBps: REFERENCE_MULTIPLE_BPS,
                floorMultipleBps: FLOOR_MULTIPLE_BPS,
                maxDiscountBps: 2_000,
                minObservationWindow: OBSERVATION,
                navMaxAge: NAV_MAX_AGE
            })
        );
        vm.prank(programmer);
        uint64 deep = bonds.openProgram(
            IERC20(address(usd)),
            ASSET_DECIMALS,
            1_500,
            VESTING,
            CAPACITY,
            uint64(block.timestamp),
            uint64(block.timestamp + 365 days)
        );
        vm.prank(quoter);
        bonds.setQuote(
            deep,
            BondDepository.Quote({
                referencePrice: leanest,
                assetPrice: ASSET_PRICE,
                observationWindow: OBSERVATION,
                expiresAt: uint64(block.timestamp + 365 days),
                evidenceHash: keccak256("deep")
            })
        );

        uint256 floor = issuance.bondFloor(leanest, 1_500, b);
        assertEq(floor, (b * FLOOR_MULTIPLE_BPS) / BPS, "now the backing multiple is the larger");
        assertGt(floor, (leanest * 8_500) / BPS, "and it is above what the discount alone would have charged");

        uint256 amount = 50_000 * ASSET_UNIT;
        vm.prank(buyer);
        uint256 id = bonds.purchase(deep, amount, 0);
        uint256 valueIn = (amount * ASSET_PRICE) / (10 ** ASSET_DECIMALS);
        assertEq(bonds.positionOf(id).potCommitted, (valueIn * SCALE) / floor, "priced at the floor, not the discount");
    }

    function test_BD09_AnExpiredOrMissingQuoteIsRefused() public {
        vm.prank(programmer);
        uint64 second = bonds.openProgram(
            IERC20(address(usd)),
            ASSET_DECIMALS,
            DISCOUNT_BPS,
            VESTING,
            CAPACITY,
            uint64(block.timestamp),
            uint64(block.timestamp + 30 days)
        );
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.NoQuote.selector, second));
        bonds.purchase(second, 1 * ASSET_UNIT, 0);

        uint64 expiry = uint64(block.timestamp + 10);
        _setQuote(REFERENCE, ASSET_PRICE, expiry);
        vm.warp(expiry);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.QuoteExpired.selector, expiry));
        bonds.purchase(1, 1 * ASSET_UNIT, 0);

        vm.prank(quoter);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.QuoteExpired.selector, uint64(block.timestamp)));
        bonds.setQuote(
            1,
            BondDepository.Quote({
                referencePrice: REFERENCE,
                assetPrice: ASSET_PRICE,
                observationWindow: OBSERVATION,
                expiresAt: uint64(block.timestamp),
                evidenceHash: keccak256("late")
            })
        );
    }

    // ============ programs ============

    function test_BD10_AProgramNeverSellsPastItsCapacity() public {
        uint256 headroom = CAPACITY - bonds.programOf(1).sold;
        uint256 b = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 floor = issuance.bondFloor(REFERENCE, DISCOUNT_BPS, b);
        // The smallest asset amount whose potOut passes the capacity.
        uint256 tooMuch = ((headroom + SCALE) * floor) / SCALE;
        uint256 assetTooMuch = (tooMuch * (10 ** ASSET_DECIMALS)) / ASSET_PRICE;
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(BondDepository.CapacityExceeded.selector, _expectedPot(assetTooMuch), CAPACITY)
        );
        bonds.purchase(1, assetTooMuch, 0);
    }

    function test_BD11_ProgramWindowsAndClosing() public {
        vm.prank(programmer);
        uint64 later = bonds.openProgram(
            IERC20(address(usd)),
            ASSET_DECIMALS,
            DISCOUNT_BPS,
            VESTING,
            CAPACITY,
            uint64(block.timestamp + 1 days),
            uint64(block.timestamp + 30 days)
        );
        vm.prank(quoter);
        bonds.setQuote(
            later,
            BondDepository.Quote({
                referencePrice: REFERENCE,
                assetPrice: ASSET_PRICE,
                observationWindow: OBSERVATION,
                expiresAt: uint64(block.timestamp + 30 days),
                evidenceHash: keccak256("q2")
            })
        );
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(BondDepository.ProgramNotOpenYet.selector, uint64(block.timestamp + 1 days))
        );
        bonds.purchase(later, 1 * ASSET_UNIT, 0);

        uint64 closesAt = bonds.programOf(1).closesAt;
        vm.warp(closesAt);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.ProgramExpired.selector, closesAt));
        bonds.purchase(1, 1 * ASSET_UNIT, 0);

        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.UnknownProgram.selector, uint64(99)));
        bonds.purchase(99, 1 * ASSET_UNIT, 0);
    }

    function test_BD12_ClosingAProgramStopsSellingAndNothingElse() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.NotAuthorized.selector, stranger));
        bonds.closeProgram(1);
        vm.prank(guardian);
        bonds.closeProgram(1);

        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.ProgramClosed.selector, uint64(1)));
        bonds.purchase(1, 1 * ASSET_UNIT, 0);

        // The position bought before the close keeps vesting and claiming.
        vm.warp(block.timestamp + VESTING);
        bonds.claim(id);
        assertEq(pot.balanceOf(buyer), bonds.positionOf(id).potCommitted, "closing is not a clawback");

        vm.prank(programmer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.UnknownProgram.selector, uint64(77)));
        bonds.closeProgram(77);
    }

    function test_BD13_PausingSellingStopsSellingAndNothingElse() public {
        uint256 id = _buy(100_000 * ASSET_UNIT);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.NotAuthorized.selector, stranger));
        bonds.setSellingPaused(true);
        vm.prank(guardian);
        bonds.setSellingPaused(true);
        vm.prank(buyer);
        vm.expectRevert(BondDepository.SellingPaused.selector);
        bonds.purchase(1, 1 * ASSET_UNIT, 0);

        vm.warp(block.timestamp + VESTING / 2);
        bonds.claim(id);
        assertGt(pot.balanceOf(buyer), 0, "vesting is not a lever");

        vm.prank(timelock);
        bonds.setSellingPaused(false);
        _buy(1_000 * ASSET_UNIT);
    }

    // ============ what this contract is not ============

    function test_BD14_ItSellsNoSeatAndReplacesNoEscrow() public {
        string[6] memory forbidden = [
            "buySeat(uint256)",
            "claimSale(uint256)",
            "openSeat(address,uint256)",
            "registerHouse(address)",
            "settle()",
            "withdrawUse(uint256)"
        ];
        for (uint256 i = 0; i < forbidden.length; i++) {
            (bool ok,) = address(bonds).call(abi.encodeWithSignature(forbidden[i], uint256(1)));
            assertFalse(ok, string.concat("the depository answered ", forbidden[i]));
        }
        // And it holds nothing: what comes in goes to custody in the same call, and what goes out is minted.
        _buy(100_000 * ASSET_UNIT);
        assertEq(usd.balanceOf(address(bonds)), 0, "no asset");
        assertEq(pot.balanceOf(address(bonds)), 0, "and no $POT");
    }

    /// @dev The depository's whole job at the boundary is to hand the issuance controller the truth: what
    /// the bond actually brought, who actually bought it, and the window the quote actually carried. None of
    /// those are visible from this side afterwards, so they are checked at the moment they cross.
    function test_BD18_TheIssuanceControllerIsToldWhatTheBondActuallyBrought() public {
        uint256 amount = 100_000 * ASSET_UNIT;
        uint256 valueIn = (amount * ASSET_PRICE) / (10 ** ASSET_DECIMALS);
        uint256 expected = _expectedPot(amount);
        uint256 bBefore = issuance.backing(issuance.base(), pot.completeSupply());
        uint256 bAfter = issuance.backing(issuance.base() + valueIn, pot.completeSupply() + expected);

        vm.expectEmit(true, true, true, true, address(issuance));
        emit IssuanceController.Committed(1, 1, buyer, expected, bBefore, bAfter, bAfter >= bBefore);
        uint256 id = _buy(amount);

        // And the commitment names the buyer, which is the audit trail from a position back to a person.
        assertEq(issuance.commitmentOf(bonds.positionOf(id).commitmentId).beneficiary, buyer);
    }

    function test_BD19_TheQuotesObservationWindowIsWhatTheControllerSees() public {
        // A window the controller will not accept has to arrive at the controller to be refused, so a
        // purchase under one is the proof that the quote's own figure is passed through rather than asserted.
        vm.prank(quoter);
        bonds.setQuote(
            1,
            BondDepository.Quote({
                referencePrice: REFERENCE,
                assetPrice: ASSET_PRICE,
                observationWindow: OBSERVATION - 1,
                expiresAt: uint64(block.timestamp + 365 days),
                evidenceHash: keccak256("short-window")
            })
        );
        uint256 before = usd.balanceOf(buyer);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(IssuanceController.ObservationTooShort.selector, OBSERVATION - 1, OBSERVATION)
        );
        bonds.purchase(1, 100_000 * ASSET_UNIT, 0);
        assertEq(usd.balanceOf(buyer), before, "and the asset stayed where it was");
    }

    // ============ guards ============

    function test_BD15_ConstructorAndProgramGuards() public {
        vm.expectRevert(BondDepository.ZeroAddress.selector);
        new BondDepository(address(0), pot, issuance, custody);
        vm.expectRevert(BondDepository.ZeroAddress.selector);
        new BondDepository(timelock, POTToken(address(0)), issuance, custody);
        vm.expectRevert(BondDepository.ZeroAddress.selector);
        new BondDepository(timelock, pot, IssuanceController(address(0)), custody);
        vm.expectRevert(BondDepository.ZeroAddress.selector);
        new BondDepository(timelock, pot, issuance, address(0));

        _denied(
            stranger,
            programRole,
            abi.encodeCall(
                bonds.openProgram, (IERC20(address(usd)), ASSET_DECIMALS, DISCOUNT_BPS, VESTING, CAPACITY, 0, 1)
            )
        );

        vm.startPrank(programmer);
        vm.expectRevert(BondDepository.ZeroAddress.selector);
        bonds.openProgram(IERC20(address(0)), ASSET_DECIMALS, DISCOUNT_BPS, VESTING, CAPACITY, 0, 1);
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.openProgram(IERC20(address(usd)), 0, DISCOUNT_BPS, VESTING, CAPACITY, 0, 1);
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.openProgram(IERC20(address(usd)), 37, DISCOUNT_BPS, VESTING, CAPACITY, 0, 1);
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.openProgram(IERC20(address(usd)), ASSET_DECIMALS, DISCOUNT_BPS, 0, CAPACITY, 0, 1);
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.openProgram(IERC20(address(usd)), ASSET_DECIMALS, DISCOUNT_BPS, VESTING, 0, 0, 1);
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.openProgram(IERC20(address(usd)), ASSET_DECIMALS, DISCOUNT_BPS, VESTING, CAPACITY, 5, 5);
        vm.stopPrank();
    }

    function test_BD16_QuoteAndPurchaseInputGuards() public {
        // Read once, up front: a read between `expectRevert` and its target consumes the expectation, and
        // the test then passes for the wrong reason.
        // Each of these is a **fresh** struct from the factory. `Quote memory b = a;` is an alias, not a
        // copy, so building them by assignment would make three assertions test the same mutation.
        // The published quote is what a page and a buyer both read, so it is read here too.
        BondDepository.Quote memory published = bonds.quoteOf(1);
        assertEq(published.referencePrice, REFERENCE, "the quote says what was set");
        assertEq(published.assetPrice, ASSET_PRICE);
        assertEq(published.observationWindow, OBSERVATION);
        assertEq(bonds.quoteOf(99).referencePrice, 0, "and an unquoted program says nothing");

        uint64 future = uint64(block.timestamp + 1 days);
        _denied(
            stranger,
            quoterRole,
            abi.encodeCall(bonds.setQuote, (1, _quote(REFERENCE, ASSET_PRICE, future, keccak256("ok"))))
        );

        vm.startPrank(quoter);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.UnknownProgram.selector, uint64(88)));
        bonds.setQuote(88, _quote(REFERENCE, ASSET_PRICE, future, keccak256("ok")));
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.setQuote(1, _quote(0, ASSET_PRICE, future, keccak256("ok")));
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.setQuote(1, _quote(REFERENCE, 0, future, keccak256("ok")));
        vm.expectRevert(BondDepository.InvalidConfig.selector);
        bonds.setQuote(1, _quote(REFERENCE, ASSET_PRICE, future, bytes32(0)));
        vm.stopPrank();

        vm.prank(buyer);
        vm.expectRevert(BondDepository.NothingToBuy.selector);
        bonds.purchase(1, 0, 0);

        uint256 amount = 1_000 * ASSET_UNIT;
        uint256 expected = _expectedPot(amount); // before the prank, for the same reason
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BondDepository.BelowMinimum.selector, expected, expected + 1));
        bonds.purchase(1, amount, expected + 1);

        vm.expectRevert(abi.encodeWithSelector(BondDepository.UnknownPosition.selector, uint256(5)));
        bonds.claim(5);
        assertEq(bonds.vestedOf(5), 0, "an unknown position has vested nothing");
    }

    /// @dev A purchase too small to round to a single atom of `$POT` buys nothing, and is refused as such
    /// rather than taking the asset for zero.
    function test_BD17_APurchaseTooSmallToBuyOneAtomIsRefused() public {
        _setQuote(REFERENCE, 1e6, uint64(block.timestamp + 365 days)); // an asset worth almost nothing
        uint256 before = usd.balanceOf(buyer);
        vm.prank(buyer);
        vm.expectRevert(BondDepository.NothingToBuy.selector);
        bonds.purchase(1, 1, 0);
        assertEq(usd.balanceOf(buyer), before, "and it took nothing on the way to refusing");
    }
}
