// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../src/platform/GenesisSale.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {SaleEscrow} from "../../src/platform/SaleEscrow.sol";
import {SalePOTReserve} from "../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../src/platform/SeatController.sol";

/// @dev Refuses every incoming transfer, to prove a refund that cannot be delivered reverts instead of
/// silently keeping the money.
contract Rejector {
    function subscribe(GenesisSale sale, uint256 seats, uint256 maxSeats, bytes32[] calldata proof) external payable {
        sale.subscribe{value: msg.value}(seats, maxSeats, proof);
    }

    function refund(GenesisSale sale, uint256 allocationId) external {
        sale.refund(allocationId);
    }
}

/// @dev K2-3 (P3-GENESIS-SALE-CONTRACT): terms that cannot change, a sale that is closed until someone opens it,
/// one settlement that either assigns the ETH by use or gives every wei back, and a claim that opens a Seat.
contract GenesisSaleTest is Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    EpochManager internal epochs;
    GenesisSale internal sale;
    SaleEscrow internal escrow;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201);
    address internal lpVault = address(0x11B0);
    address internal reserveUse = address(0x2E5E);
    address internal buildUse = address(0xB011D);
    address internal growthUse = address(0x620);

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant SEATS_FOR_SALE = 1_500;
    uint256 internal constant SOFT_CAP = 450; // 30% of the seats for sale (D-K5 draft)
    uint256 internal constant PRICE = 0.1 ether;
    uint256 internal constant EPOCH_LENGTH = 30 days;

    uint64 internal saleStart;
    uint64 internal saleEnd;
    uint64 internal settleBy;
    uint64 internal activationTime;
    bytes32 internal root;
    bytes32 internal adminRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats = new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, 180 days, 30 days);
        epochs = new EpochManager(block.timestamp, EPOCH_LENGTH, 3);
        saleStart = uint64(block.timestamp + 1 days);
        saleEnd = uint64(block.timestamp + 15 days);
        settleBy = uint64(block.timestamp + 18 days);
        activationTime = uint64(block.timestamp + 20 days);
        sale = new GenesisSale(timelock, registry, seats, epochs);
        escrow = sale.ESCROW();
        adminRole = sale.DEFAULT_ADMIN_ROLE();
        vm.startPrank(timelock);
        seats.grantRole(seats.SALE_ROLE(), address(sale));
        registry.grantRole(registry.REGISTRAR_ROLE(), address(sale));
        vm.stopPrank();
        // The genesis table put the sale principal in the reserve before the sale opens.
        pot.mint(address(seats.RESERVE()), SEATS_FOR_SALE * K);
        // A three-leaf list: alice may take 400 seats, bob 200, the rejector 1.
        root = _root();
        vm.deal(alice, 1_000 ether);
        vm.deal(bob, 1_000 ether);
        vm.deal(carol, 1_000 ether);
    }

    // ---- the eligibility list: three leaves, so a proof is two hashes ----

    function _leaf(address who, uint256 maxSeats) internal pure returns (bytes32) {
        return keccak256(abi.encode(who, maxSeats));
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function _leaves() internal view returns (bytes32[3] memory) {
        return [_leaf(alice, 400), _leaf(bob, 200), _leaf(address(rejector), 1)];
    }

    Rejector internal rejector;

    function _root() internal returns (bytes32) {
        rejector = new Rejector();
        bytes32[3] memory l = _leaves();
        return _pair(_pair(l[0], l[1]), l[2]);
    }

    function _proof(uint256 index) internal view returns (bytes32[] memory proof) {
        bytes32[3] memory l = _leaves();
        proof = new bytes32[](2);
        if (index == 0) {
            proof[0] = l[1];
            proof[1] = l[2];
        } else if (index == 1) {
            proof[0] = l[0];
            proof[1] = l[2];
        } else {
            proof = new bytes32[](1);
            proof[0] = _pair(l[0], l[1]);
        }
    }

    function _terms() internal view returns (GenesisSale.Terms memory) {
        return GenesisSale.Terms({
            priceWeiPerSeat: PRICE,
            seatsForSale: SEATS_FOR_SALE,
            softCapSeats: SOFT_CAP,
            saleStart: saleStart,
            saleEnd: saleEnd,
            settleBy: settleBy,
            activationTime: activationTime,
            eligibilityRoot: root,
            termsHash: keccak256("founding-sale-terms-v1"),
            uses: [
                GenesisSale.Use({to: lpVault, bps: 4_000}),
                GenesisSale.Use({to: reserveUse, bps: 3_000}),
                GenesisSale.Use({to: buildUse, bps: 2_000}),
                GenesisSale.Use({to: growthUse, bps: 1_000})
            ]
        });
    }

    function _freeze() internal {
        vm.prank(timelock);
        sale.freezeTerms(_terms());
    }

    function _subscribe(address who, uint256 count, uint256 maxSeats, uint256 index) internal returns (uint256) {
        vm.prank(who);
        return sale.subscribe{value: count * PRICE}(count, maxSeats, _proof(index));
    }

    function _checkEscrow() internal view {
        assertEq(
            escrow.accepted() + escrow.refundable() + escrow.refunded(),
            escrow.received(),
            "accepted + refundable + refunded == received"
        );
        assertGe(
            address(escrow).balance, escrow.refundable() + escrow.acceptedUnpaid(), "the escrow covers what it owes"
        );
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploySale(address timelock_, HouseRegistry registry_, SeatController seats_, EpochManager epochs_)
        external
        returns (GenesisSale)
    {
        return new GenesisSale(timelock_, registry_, seats_, epochs_);
    }

    function test_GS01_ConstructorAndFirstState() public {
        vm.expectRevert(GenesisSale.ZeroAddress.selector);
        this.deploySale(address(0), registry, seats, epochs);
        vm.expectRevert(GenesisSale.ZeroAddress.selector);
        this.deploySale(timelock, HouseRegistry(address(0)), seats, epochs);
        vm.expectRevert(GenesisSale.ZeroAddress.selector);
        this.deploySale(timelock, registry, SeatController(address(0)), epochs);
        vm.expectRevert(GenesisSale.ZeroAddress.selector);
        this.deploySale(timelock, registry, seats, EpochManager(address(0)));
        GenesisSale fresh = this.deploySale(timelock, registry, seats, epochs);
        assertEq(uint8(fresh.state()), uint8(GenesisSale.State.Draft));
        assertEq(address(fresh.ESCROW().SALE()), address(fresh));
        assertTrue(fresh.hasRole(adminRole, timelock));
        // Nothing can happen in Draft.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Draft)));
        vm.prank(alice);
        fresh.subscribe{value: PRICE}(1, 400, _proof(0));
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Draft)));
        fresh.settle();
    }

    function test_GS02_TermsAreFrozenOnceAndValidated() public {
        GenesisSale.Terms memory t = _terms();
        vm.startPrank(timelock);
        t.priceWeiPerSeat = 0;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.seatsForSale = 0;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.softCapSeats = SEATS_FOR_SALE + 1;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.saleEnd = saleStart;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.saleStart = uint64(block.timestamp - 1);
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.uses[0].bps = 3_999;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        t = _terms();
        t.uses[2].to = address(0);
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        // Seats cannot start earning before the sale that sells them has ended.
        t = _terms();
        t.activationTime = t.saleEnd - 1;
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        // Terms nobody published are not terms: the hash is what a subscriber checks them against.
        t = _terms();
        t.termsHash = bytes32(0);
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        vm.stopPrank();
        // Only the Timelock freezes them.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        vm.prank(alice);
        sale.freezeTerms(_terms());
        _freeze();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Frozen));
        assertEq(seats.reservedOpen(), SEATS_FOR_SALE, "the seats are set aside the moment the terms are frozen");
        GenesisSale.Terms memory frozen = sale.terms();
        assertEq(frozen.priceWeiPerSeat, PRICE);
        assertEq(frozen.eligibilityRoot, root);
        // Never again, not even by the Timelock.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Frozen)));
        vm.prank(timelock);
        sale.freezeTerms(_terms());
    }

    function test_GS03_ASaleWithNoListIsClosedToEveryone() public {
        GenesisSale.Terms memory t = _terms();
        t.eligibilityRoot = bytes32(0);
        vm.prank(timelock);
        sale.freezeTerms(t);
        vm.warp(saleStart);
        bytes32[] memory none = new bytes32[](0);
        vm.expectRevert(GenesisSale.EligibilityRequired.selector);
        vm.prank(alice);
        sale.subscribe{value: PRICE}(1, 400, none);
        // Nobody at all: not the Timelock either.
        vm.deal(timelock, 1 ether);
        vm.expectRevert(GenesisSale.EligibilityRequired.selector);
        vm.prank(timelock);
        sale.subscribe{value: PRICE}(1, 400, none);
    }

    function test_GS04_SubscribeGuards() public {
        _freeze();
        // Before the window.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.NotOpen.selector, saleStart, saleEnd));
        vm.prank(alice);
        sale.subscribe{value: PRICE}(1, 400, _proof(0));
        vm.warp(saleStart);
        vm.startPrank(alice);
        vm.expectRevert(GenesisSale.InvalidSeatCount.selector);
        sale.subscribe{value: 0}(0, 400, _proof(0));
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongPayment.selector, 2 * PRICE, PRICE));
        sale.subscribe{value: PRICE}(2, 400, _proof(0));
        // A proof for someone else, or for a larger cap than the list allows, is not a proof.
        vm.expectRevert(GenesisSale.NotEligible.selector);
        sale.subscribe{value: PRICE}(1, 401, _proof(0));
        vm.expectRevert(GenesisSale.NotEligible.selector);
        sale.subscribe{value: PRICE}(1, 200, _proof(1));
        // The subject's own cap in the list.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.OverSubjectCap.selector, uint256(401), uint256(400)));
        sale.subscribe{value: 401 * PRICE}(401, 400, _proof(0));
        vm.stopPrank();
        // After the window.
        vm.warp(saleEnd);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.NotOpen.selector, saleStart, saleEnd));
        vm.prank(alice);
        sale.subscribe{value: PRICE}(1, 400, _proof(0));
    }

    function test_GS05_SubscriptionsAccumulateAndRespectTheirCaps() public {
        _freeze();
        vm.warp(saleStart);
        uint256 first = _subscribe(alice, 300, 400, 0);
        uint256 second = _subscribe(bob, 200, 200, 1);
        assertEq(first, 1);
        assertEq(second, 2);
        assertEq(sale.seatsSold(), 500);
        assertEq(escrow.received(), 500 * PRICE);
        assertEq(escrow.refundable(), 500 * PRICE, "while the sale is open every wei could still come back");
        assertEq(escrow.accepted(), 0);
        _checkEscrow();
        GenesisSale.Allocation memory a = sale.allocationOf(first);
        assertEq(a.subscriber, alice);
        assertEq(a.seats, 300);
        assertEq(a.paid, 300 * PRICE);
        assertFalse(a.claimed);
        assertFalse(a.refunded);
        // A second subscription is a second allocation, and the subject's cap counts both.
        uint256 third = _subscribe(alice, 100, 400, 0);
        assertEq(sale.seatsOf(alice), 400);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.OverSubjectCap.selector, uint256(401), uint256(400)));
        vm.prank(alice);
        sale.subscribe{value: PRICE}(1, 400, _proof(0));
        assertEq(third, 3);
        assertEq(sale.allocationCount(), 3);
        _checkEscrow();
    }

    function test_GS06_TheHardCapIsTheSeatsForSale() public {
        GenesisSale.Terms memory t = _terms();
        t.seatsForSale = 400;
        t.softCapSeats = 100;
        vm.prank(timelock);
        sale.freezeTerms(t);
        vm.warp(saleStart);
        _subscribe(alice, 300, 400, 0);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.SoldOut.selector, uint256(200), uint256(100)));
        vm.prank(bob);
        sale.subscribe{value: 200 * PRICE}(200, 200, _proof(1));
        _subscribe(bob, 100, 200, 1);
        assertEq(sale.seatsSold(), 400);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.SoldOut.selector, uint256(1), uint256(0)));
        vm.prank(bob);
        sale.subscribe{value: PRICE}(1, 200, _proof(1));
        _checkEscrow();
    }

    function test_GS07_SettlementAssignsTheEthByUse() public {
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        // Not before the end.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.SaleNotOver.selector, saleEnd));
        sale.settle();
        vm.warp(saleEnd);
        uint256 total = 600 * PRICE;
        // Settlement is permissionless.
        vm.prank(carol);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled));
        assertEq(escrow.accepted(), total);
        assertEq(escrow.refundable(), 0);
        // The settlement assigns; it does not send. Nothing has moved yet.
        assertEq(sale.useOwedOf(0), total * 4_000 / 10_000);
        assertEq(sale.useOwedOf(1), total * 3_000 / 10_000);
        assertEq(sale.useOwedOf(2), total * 2_000 / 10_000);
        assertEq(sale.useOwedOf(3), total * 1_000 / 10_000);
        assertEq(lpVault.balance, 0, "a use holds nothing until it is withdrawn");
        assertEq(address(escrow).balance, total, "and the escrow still holds all of it");
        // A withdrawal is permissionless and pays the address the frozen terms name, once.
        vm.prank(carol);
        sale.withdrawUse(0);
        assertEq(lpVault.balance, total * 4_000 / 10_000);
        assertEq(sale.useOwedOf(0), 0);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.NothingOwed.selector, uint256(0)));
        sale.withdrawUse(0);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.UnknownUse.selector, uint256(4)));
        sale.withdrawUse(4);
        for (uint256 i = 1; i < 4; i++) {
            sale.withdrawUse(i);
        }
        assertEq(reserveUse.balance, total * 3_000 / 10_000);
        assertEq(buildUse.balance, total * 2_000 / 10_000);
        assertEq(growthUse.balance, total * 1_000 / 10_000);
        assertEq(address(escrow).balance, 0, "and then the escrow is empty");
        // The seats that sold are committed in the reserve; the rest of the reservation is released.
        assertEq(seats.committedUnclaimed(), 600);
        assertEq(seats.reservedOpen(), 0);
        assertEq(seats.RESERVE().unclaimedSalePOT(), 600 * K);
        _checkEscrow();
        // Once only.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Settled)));
        sale.settle();
    }

    function test_GS08_ClaimOpensASeatPosition() public {
        _freeze();
        vm.warp(saleStart);
        uint256 id = _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        // Not before settlement.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Open)));
        vm.prank(alice);
        sale.claim(id);
        vm.warp(saleEnd);
        sale.settle();
        // Only the subscriber.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.NotSubscriber.selector, id, bob));
        vm.prank(bob);
        sale.claim(id);
        vm.prank(alice);
        uint256 positionId = sale.claim(id);
        // A House was registered for a subscriber who had none, and the position holds the seats.
        uint256 houseId = registry.houseIdOf(alice);
        assertEq(houseId, 1);
        assertTrue(registry.houseOf(houseId).founding, "a founding sale makes a founding House");
        SeatController.Position memory p = seats.positionOf(positionId);
        assertEq(p.houseId, houseId);
        assertEq(p.seats, 400);
        assertEq(p.principal, 400 * K);
        assertEq(p.activateAt, activationTime, "a claim before T0 activates at T0");
        assertEq(uint8(p.state), uint8(SeatController.State.Pending));
        assertTrue(sale.allocationOf(id).claimed);
        // Once only, and a refund is impossible on a settled sale.
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.AlreadyClaimed.selector, id));
        sale.claim(id);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Settled)));
        sale.refund(id);
        vm.stopPrank();
        _checkEscrow();
    }

    function test_GS08b_AnAllocationOrAUseThatDoesNotExistIsNamed() public {
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        vm.warp(saleEnd);
        sale.settle();
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.UnknownAllocation.selector, uint256(99)));
        vm.prank(alice);
        sale.claim(99);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.UnknownUse.selector, uint256(4)));
        sale.useOwedOf(4);
    }

    function test_GS09_ALateClaimActivatesInTheNextEpoch() public {
        _freeze();
        vm.warp(saleStart);
        uint256 id = _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        vm.warp(saleEnd);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled));
        // Well past T0: the position cannot pretend it was there from the start.
        vm.warp(activationTime + 45 days);
        vm.prank(alice);
        uint256 positionId = sale.claim(id);
        uint64 current = epochs.epochAt(block.timestamp);
        assertEq(seats.positionOf(positionId).activateAt, uint64(epochs.epochStart(current + 1)), "the next epoch");
        assertGt(seats.positionOf(positionId).activateAt, block.timestamp);
    }

    function test_GS10_AFailedSaleGivesEveryWeiBack() public {
        _freeze();
        vm.warp(saleStart);
        uint256 aliceId = _subscribe(alice, 100, 400, 0);
        uint256 bobId = _subscribe(bob, 200, 200, 1);
        assertLt(sale.seatsSold(), SOFT_CAP);
        vm.warp(saleEnd);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed));
        assertEq(escrow.accepted(), 0);
        assertEq(escrow.refundable(), 300 * PRICE);
        // Nothing was assigned to any use, and there is nothing to withdraw.
        assertEq(sale.useOwedOf(0), 0);
        assertEq(sale.useOwedOf(1), 0);
        assertEq(lpVault.balance, 0);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Failed)));
        sale.withdrawUse(0);
        // The whole reservation goes back to the ledger, and nothing was committed.
        assertEq(seats.reservedOpen(), 0);
        assertEq(seats.committedUnclaimed(), 0);
        // Refunds are self-serve, once each, by the subscriber only.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.NotSubscriber.selector, aliceId, bob));
        vm.prank(bob);
        sale.refund(aliceId);
        uint256 before = alice.balance;
        vm.prank(alice);
        sale.refund(aliceId);
        assertEq(alice.balance - before, 100 * PRICE);
        _checkEscrow();
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.AlreadyRefunded.selector, aliceId));
        vm.prank(alice);
        sale.refund(aliceId);
        // A failed sale can never open a position.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Failed)));
        vm.prank(bob);
        sale.claim(bobId);
        vm.prank(bob);
        sale.refund(bobId);
        assertEq(escrow.refundable(), 0);
        assertEq(escrow.refunded(), 300 * PRICE);
        assertEq(address(escrow).balance, 0);
        _checkEscrow();
    }

    function test_GS11_TheSoftCapIsExactlyTheThreshold() public {
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 50, 200, 1);
        assertEq(sale.seatsSold(), SOFT_CAP);
        vm.warp(saleEnd);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled), "reaching the soft cap is enough");
    }

    function test_GS11b_OneSeatShortOfTheSoftCapFails() public {
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 49, 200, 1);
        assertEq(sale.seatsSold(), SOFT_CAP - 1);
        vm.warp(saleEnd);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed), "one seat short is short");
    }

    function test_GS15_ASplitWithARemainderStillPaysOutTheWholeAcceptedTotal() public {
        // Three equal uses and a token fourth: the shares cannot divide the total exactly.
        GenesisSale.Terms memory t = _terms();
        t.priceWeiPerSeat = 1;
        t.uses[0].bps = 3_333;
        t.uses[1].bps = 3_333;
        t.uses[2].bps = 3_333;
        t.uses[3].bps = 1;
        vm.prank(timelock);
        sale.freezeTerms(t);
        vm.warp(saleStart);
        vm.prank(alice);
        sale.subscribe{value: 400}(400, 400, _proof(0));
        vm.prank(bob);
        sale.subscribe{value: 50}(50, 200, _proof(1));
        vm.warp(saleEnd);
        sale.settle();
        uint256 total = SOFT_CAP;
        assertEq(escrow.accepted(), total);
        for (uint256 i = 0; i < 4; i++) {
            sale.withdrawUse(i);
        }
        assertEq(lpVault.balance, total * 3_333 / 10_000);
        assertEq(reserveUse.balance, total * 3_333 / 10_000);
        assertEq(buildUse.balance, total * 3_333 / 10_000);
        // The last use takes the remainder, so nothing is stranded.
        assertEq(growthUse.balance, total - 3 * (total * 3_333 / 10_000));
        assertEq(lpVault.balance + reserveUse.balance + buildUse.balance + growthUse.balance, total);
        assertEq(escrow.acceptedUnpaid(), 0, "a settled sale leaves nothing behind");
        assertEq(address(escrow).balance, 0);
        _checkEscrow();
    }

    function test_GS16_ASubscriberThatAlreadyHasAHouseKeepsIt() public {
        // A partner that joined the platform earlier subscribes to the sale: the claim must use its House, not
        // try to give it a second one.
        bytes32 registrarRole = registry.REGISTRAR_ROLE();
        vm.startPrank(timelock);
        registry.grantRole(registrarRole, timelock);
        uint256 existing = registry.register(alice, false);
        vm.stopPrank();
        _freeze();
        vm.warp(saleStart);
        uint256 id = _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        vm.warp(saleEnd);
        sale.settle();
        vm.prank(alice);
        uint256 positionId = sale.claim(id);
        assertEq(seats.positionOf(positionId).houseId, existing, "the existing House is used");
        assertEq(registry.houseCount(), 1, "no second House was created; bob has not claimed yet");
        assertFalse(registry.houseOf(existing).founding, "a House does not become founding by subscribing later");
    }

    function test_GS17_TheEscrowRefusesToPayWhatItDoesNotHold() public {
        // A stand-alone escrow with this test as its sale, so the guards can be reached: through the sale the
        // amounts always fit, and then these checks are the last line of defence.
        SaleEscrow bare = new SaleEscrow(address(this));
        vm.deal(address(this), 10 ether);
        bare.deposit{value: 1 ether}(alice);
        assertEq(bare.refundable(), 1 ether);
        // Nothing has been accepted, so no use can be paid.
        vm.expectRevert(abi.encodeWithSelector(SaleEscrow.NotAccepted.selector, uint256(1), uint256(0)));
        bare.payUse(alice, 1);
        vm.expectRevert(abi.encodeWithSelector(SaleEscrow.NotRefundable.selector, 1 ether + 1, 1 ether));
        bare.payRefund(alice, 1 ether + 1);
        assertEq(bare.accept(), 1 ether);
        // Now it is accepted, it can no longer be refunded.
        vm.expectRevert(abi.encodeWithSelector(SaleEscrow.NotRefundable.selector, uint256(1), uint256(0)));
        bare.payRefund(alice, 1);
        vm.expectRevert(abi.encodeWithSelector(SaleEscrow.NotAccepted.selector, 1 ether + 1, 1 ether));
        bare.payUse(alice, 1 ether + 1);
        bare.payUse(alice, 1 ether);
        assertEq(bare.acceptedUnpaid(), 0);
        assertEq(bare.accepted() + bare.refundable() + bare.refunded(), bare.received());
    }

    /// @dev The eligibility service builds the list off chain; these are its leaves, its root and its proofs for
    /// three subjects, produced by `play402_FE/src/adapters/eligibility-service` and pasted in. If the two ever
    /// disagree, a real subscriber's proof would be refused, so the vector is checked here rather than assumed.
    /// @dev K2-7 finding 02. A use that cannot receive ETH used to make `settle()` revert for ever, leaving the
    /// sale in `Open`: no claim, no refund, the subscribers' money stuck. The obvious choice for the LP line —
    /// the market liquidity vault — is exactly such an address: it holds ERC-20 pool assets and has no
    /// `receive`. The settlement now assigns rather than sends, so an unreachable recipient costs that one line
    /// its own withdrawal and nothing else.
    function test_GS19_AUseThatCannotReceiveETHCostsOnlyItsOwnLine() public {
        Rejector sink = new Rejector();
        GenesisSale.Terms memory terms = _terms();
        terms.uses[2] = GenesisSale.Use({to: address(sink), bps: 2_000});
        vm.prank(timelock);
        sale.freezeTerms(terms);
        vm.warp(saleStart);
        uint256 aliceId = _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 200, 200, 1);
        vm.warp(saleEnd);
        // The settlement goes through, whatever that address is.
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled), "the settlement is not hostage to a use");
        uint256 total = 600 * PRICE;
        assertEq(sale.useOwedOf(2), total * 2_000 / 10_000, "the unreachable line is assigned its share");

        // Every other line takes its own money.
        for (uint256 i = 0; i < 4; i++) {
            if (i == 2) continue;
            sale.withdrawUse(i);
        }
        assertEq(lpVault.balance, total * 4_000 / 10_000);
        // Only that one withdrawal fails, and it stays owed rather than vanishing.
        vm.expectRevert(SaleEscrow.TransferFailed.selector);
        sale.withdrawUse(2);
        assertEq(sale.useOwedOf(2), total * 2_000 / 10_000, "still owed, and still withdrawable later");
        assertEq(address(escrow).balance, total * 2_000 / 10_000);

        // And the sale itself carried on: a subscriber can still claim a Seat.
        vm.prank(alice);
        uint256 positionId = sale.claim(aliceId);
        assertEq(seats.positionOf(positionId).seats, 400);
        _checkEscrow();
    }

    function test_GS20_TheEscrowIsClosedToEveryPathButItsSale() public {
        vm.expectRevert(SaleEscrow.ZeroAddress.selector);
        this.deployEscrow(address(0));
        // An allocation that does not exist is named as such, not read as a zeroed one.
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.UnknownAllocation.selector, uint256(1)));
        sale.allocationOf(1);
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 1, 400, 0);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.UnknownAllocation.selector, uint256(2)));
        sale.allocationOf(2);
        // A plain transfer in is refused by name: the escrow holds nothing its books do not describe.
        vm.deal(carol, 1 ether);
        vm.prank(carol);
        (bool ok, bytes memory returned) = address(escrow).call{value: 1 ether}("");
        assertFalse(ok, "a plain transfer is refused");
        assertEq(returned, abi.encodeWithSelector(SaleEscrow.DirectTransfer.selector), "and says why");
        assertEq(address(escrow).balance, 1 * PRICE, "only the subscription is in there");
    }

    function deployEscrow(address sale_) external returns (SaleEscrow) {
        return new SaleEscrow(sale_);
    }

    function test_GS18_TheEligibilityServiceProducesProofsThisContractAccepts() public {
        address a = 0x00000000000000000000000000000000000A11cE;
        address b = 0x0000000000000000000000000000000000000B0b;
        address c = 0x000000000000000000000000000000000000ca01;
        assertEq(
            keccak256(abi.encode(a, uint256(400))), 0xcbd932a26ad29a62798af690f12e25b51c1025f5bc24c91e1d31595ef235903a
        );
        assertEq(
            keccak256(abi.encode(b, uint256(200))), 0x611b3a43ecd1fec083c97d15f80864fb09f4a2ff9c08af6fdd2fc15319e019fb
        );
        assertEq(
            keccak256(abi.encode(c, uint256(1))), 0x716ee1e2af1b3687c65f7d01561aa106fb67f662ca00ee148289af1f7ea02264
        );
        bytes32 serviceRoot = 0x06925f2ef4392a988eb05abe96dc071e587aa18b551b321fd22ad46c21f5dd78;
        GenesisSale.Terms memory t = _terms();
        t.eligibilityRoot = serviceRoot;
        vm.prank(timelock);
        sale.freezeTerms(t);
        vm.warp(saleStart);
        vm.deal(a, 100 ether);
        vm.deal(c, 1 ether);
        // The service's proof for the first subject, used exactly as it produced it.
        bytes32[] memory proofA = new bytes32[](2);
        proofA[0] = 0x611b3a43ecd1fec083c97d15f80864fb09f4a2ff9c08af6fdd2fc15319e019fb;
        proofA[1] = 0x716ee1e2af1b3687c65f7d01561aa106fb67f662ca00ee148289af1f7ea02264;
        vm.prank(a);
        sale.subscribe{value: 400 * PRICE}(400, 400, proofA);
        // And for the odd leaf, whose proof is a single node.
        bytes32[] memory proofC = new bytes32[](1);
        proofC[0] = 0x383c99c8a5b1b8b0ffc06edbded94a2a0e3b79edffc9ef758d121f34c6909cab;
        vm.prank(c);
        sale.subscribe{value: PRICE}(1, 1, proofC);
        assertEq(sale.seatsSold(), 401);
        // A cap the service did not attest to is not in the tree, so the proof fails.
        vm.prank(c);
        vm.expectRevert(GenesisSale.NotEligible.selector);
        sale.subscribe{value: PRICE}(1, 2, proofC);
    }

    receive() external payable {}

    function test_GS12_NobodyCanTakeTheEthAnywhereElse() public {
        _freeze();
        vm.warp(saleStart);
        _subscribe(alice, 400, 400, 0);
        // Only the sale moves anything out of the escrow, whoever asks.
        vm.startPrank(timelock);
        vm.expectRevert(SaleEscrow.NotSale.selector);
        escrow.payUse(timelock, 1);
        vm.expectRevert(SaleEscrow.NotSale.selector);
        escrow.payRefund(timelock, 1);
        vm.expectRevert(SaleEscrow.NotSale.selector);
        escrow.accept();
        vm.stopPrank();
        // A plain transfer into the escrow is refused: every wei must come through a subscription.
        vm.prank(carol);
        (bool ok,) = address(escrow).call{value: 1 ether}("");
        assertFalse(ok, "the escrow takes no money it cannot account for");
        _checkEscrow();
        assertEq(address(escrow).balance, 400 * PRICE);
    }

    function test_GS13_ARefundThatCannotBeDeliveredReverts() public {
        _freeze();
        vm.warp(saleStart);
        vm.deal(address(rejector), 1 ether);
        vm.prank(address(rejector));
        rejector.subscribe{value: PRICE}(sale, 1, 1, _proof(2));
        uint256 id = sale.allocationCount();
        vm.warp(saleEnd);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed));
        // The money stays owed rather than disappearing into a failed transfer.
        vm.expectRevert(GenesisSale.TransferFailed.selector);
        rejector.refund(sale, id);
        assertEq(escrow.refundable(), PRICE);
        assertFalse(sale.allocationOf(id).refunded);
        _checkEscrow();
    }

    function testFuzz_GS14_TheEscrowAlwaysBalances(uint8 aliceSeats, uint8 bobSeats, bool late) public {
        uint256 a = uint256(aliceSeats) % 400 + 1;
        uint256 b = uint256(bobSeats) % 200 + 1;
        _freeze();
        vm.warp(saleStart);
        uint256 aliceId = _subscribe(alice, a, 400, 0);
        uint256 bobId = _subscribe(bob, b, 200, 1);
        _checkEscrow();
        vm.warp(saleEnd);
        sale.settle();
        _checkEscrow();
        if (a + b >= SOFT_CAP) {
            assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled));
            assertEq(escrow.accepted(), (a + b) * PRICE);
            // The four uses are assigned the whole of it, and taking all four empties the escrow exactly.
            assertEq(sale.useOwedOf(0) + sale.useOwedOf(1) + sale.useOwedOf(2) + sale.useOwedOf(3), (a + b) * PRICE);
            for (uint256 i = 0; i < 4; i++) {
                sale.withdrawUse(i);
            }
            assertEq(lpVault.balance + reserveUse.balance + buildUse.balance + growthUse.balance, (a + b) * PRICE);
            if (late) vm.warp(activationTime + 100 days);
            vm.prank(alice);
            uint256 p1 = sale.claim(aliceId);
            vm.prank(bob);
            uint256 p2 = sale.claim(bobId);
            assertEq(seats.positionOf(p1).seats, a);
            assertEq(seats.positionOf(p2).seats, b);
            assertEq(seats.everIssued(), a + b);
            assertGe(seats.positionOf(p1).activateAt, activationTime);
        } else {
            assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed));
            vm.prank(alice);
            sale.refund(aliceId);
            vm.prank(bob);
            sale.refund(bobId);
            assertEq(escrow.refunded(), (a + b) * PRICE);
            assertEq(address(escrow).balance, 0);
            assertEq(seats.everIssued(), 0);
        }
        _checkEscrow();
    }

    function test_GS21_ASaleNobodyCouldSettleInTimeFailsAndEverySubscriberGetsTheirEthBack() public {
        // A sale whose principal line never reached its reserve: settlement is refused for as long as that lasts.
        SeatController unfunded =
            new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, 180 days, 30 days);
        GenesisSale stuck = new GenesisSale(timelock, registry, unfunded, epochs);
        vm.startPrank(timelock);
        unfunded.grantRole(unfunded.SALE_ROLE(), address(stuck));
        stuck.freezeTerms(_terms());
        vm.stopPrank();
        vm.warp(saleStart);
        vm.prank(alice);
        uint256 a = stuck.subscribe{value: 400 * PRICE}(400, 400, _proof(0));
        vm.prank(bob);
        uint256 b = stuck.subscribe{value: 200 * PRICE}(200, 200, _proof(1));

        vm.warp(saleEnd);
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotFunded.selector, 600 * K, uint256(0)));
        stuck.settle();
        vm.warp(settleBy);
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotFunded.selector, 600 * K, uint256(0)));
        stuck.settle();
        assertEq(uint8(stuck.state()), uint8(GenesisSale.State.Open), "at the deadline it can still be tried");

        // One second past the deadline the only outcome is failure, although it sold more than its soft cap.
        vm.warp(uint256(settleBy) + 1);
        vm.expectEmit(address(stuck));
        emit GenesisSale.Failed(600, SOFT_CAP);
        stuck.settle();
        assertEq(uint8(stuck.state()), uint8(GenesisSale.State.Failed));
        assertEq(unfunded.reservedOpen(), 0, "the seats set aside went back to the ledger");
        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;
        vm.prank(alice);
        stuck.refund(a);
        vm.prank(bob);
        stuck.refund(b);
        assertEq(alice.balance - aliceBefore, 400 * PRICE);
        assertEq(bob.balance - bobBefore, 200 * PRICE);
        assertEq(address(stuck.ESCROW()).balance, 0, "nothing stays in escrow");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Failed)));
        stuck.claim(a);
    }

    function test_GS22_TheDeadlineIsPartOfTheTermsAndBindsEvenASaleThatSoldEnough() public {
        GenesisSale.Terms memory t = _terms();
        t.settleBy = t.saleEnd;
        vm.prank(timelock);
        vm.expectRevert(GenesisSale.InvalidTerms.selector);
        sale.freezeTerms(t);
        assertEq(sale.terms().settleBy, 0, "nothing was frozen");

        _freeze();
        assertEq(sale.terms().settleBy, settleBy);
        vm.warp(saleStart);
        uint256 a = _subscribe(alice, 400, 400, 0);
        _subscribe(bob, 100, 200, 1);
        // Enough was sold and the reserve holds the principal, but nobody settled before the deadline.
        vm.warp(uint256(settleBy) + 1);
        sale.settle();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed));
        assertEq(sale.useOwedOf(0), 0, "no use was assigned anything");
        uint256 before = alice.balance;
        vm.prank(alice);
        sale.refund(a);
        assertEq(alice.balance - before, 400 * PRICE);
        _checkEscrow();
    }
}
