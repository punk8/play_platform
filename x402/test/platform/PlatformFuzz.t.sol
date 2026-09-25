// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../src/platform/GenesisSale.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {SaleEscrow} from "../../src/platform/SaleEscrow.sol";
import {SalePOTReserve} from "../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../src/platform/SeatPowerController.sol";
import {MerkleLib} from "./utils/MerkleLib.sol";

/// @dev K2-7 domain D3 (P3-K2-TEST-DOMAINS-CONTRACT section 3): one stated property each, over a bounded random
/// input space. Every property is written so that it could be false — an assertion that cannot fail is not a test.
contract PlatformFuzzTest is Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    SalePOTReserve internal reserve;
    EpochManager internal epochs;
    GenesisSale internal sale;
    SaleEscrow internal escrow;
    SeatPowerController internal power;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal buyer = address(0xB0FE4);
    address[4] internal uses = [address(0x11B0), address(0x2E5E), address(0xB011D), address(0x620)];

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant SEATS_FOR_SALE = 1_200;
    uint256 internal constant SOFT_CAP = 300;
    uint256 internal constant PRICE = 0.1 ether;
    uint256 internal constant EPOCH_LENGTH = 30 days;
    uint256 internal constant MIN_LOCK = 3 days;
    uint256 internal constant EXIT_COOLDOWN = 2 days;

    /// @dev The root the TypeScript eligibility service produces for the five subjects of the invariant
    /// harness, computed with `buildAttestationSet` on 2026-09-22. It is here so the off-chain builder and the
    /// on-chain verifier cannot drift apart: a change to either has to change this line.
    bytes32 internal constant TS_PARITY_ROOT = 0x76048a8763f95fabce0c99be50841ddb5b2a7c88c2655ed30be38b633e7ab67a;

    function setUp() public {
        vm.warp(1_800_000_000);
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats =
            new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, MIN_LOCK, EXIT_COOLDOWN);
        reserve = seats.RESERVE();
        epochs = new EpochManager(block.timestamp, EPOCH_LENGTH, 3);
        sale = new GenesisSale(timelock, registry, seats, epochs);
        escrow = sale.ESCROW();
        power = new SeatPowerController(timelock, seats, epochs);
        vm.startPrank(timelock);
        seats.grantRole(seats.SALE_ROLE(), address(sale));
        registry.grantRole(registry.REGISTRAR_ROLE(), address(sale));
        seats.setSeatPowerHook(power);
        vm.stopPrank();
        // Funded for every seat the cap admits: this file drives the ledger directly, past one sale's share.
        pot.mint(address(reserve), N_CAP * K);
        vm.deal(buyer, 2_000_000 ether);
    }

    // ============ F1 + F7: the cap and the principal ============

    /// @dev The three counters never overlap and never pass the cap, whatever order they are moved in, and every
    /// position's principal is exactly its unwithdrawn seats times `K`.
    function testFuzz_F1_F7_TheCapHoldsOverAnyOrderOfLedgerCalls(uint256 seed, uint8 steps) public {
        uint256 count = bound(steps, 1, 40);
        uint256 houseId = _house(address(0xA11CE));
        address saleRole = address(sale);
        for (uint256 i = 0; i < count; i++) {
            uint256 draw = uint256(keccak256(abi.encode(seed, i)));
            uint256 kind = draw % 4;
            uint256 amount = bound(draw >> 8, 1, 400);
            vm.startPrank(saleRole);
            if (kind == 0) {
                if (seats.seatsAccountedFor() + amount <= N_CAP) seats.reserveSeats(amount);
            } else if (kind == 1) {
                if (amount <= seats.reservedOpen()) seats.releaseReservation(amount);
            } else if (kind == 2) {
                if (amount <= seats.reservedOpen()) seats.commitSeats(amount);
            } else if (amount <= seats.committedUnclaimed()) {
                seats.createPosition(houseId, amount, uint64(block.timestamp + 1));
            }
            vm.stopPrank();
            assertLe(seats.seatsAccountedFor(), N_CAP, "F7 the three counters never pass the cap");
            assertEq(reserve.unclaimedSalePOT(), seats.committedUnclaimed() * K, "F7 the reserve matches what is owed");
            uint256 positions = seats.positionCount();
            uint256 principalSum;
            for (uint256 id = 1; id <= positions; id++) {
                principalSum += _principalOf(id);
            }
            assertEq(principalSum, seats.VAULT().principalOutstanding(), "F1 principal == unwithdrawnSeats * K");
        }
    }

    // ============ F2: the settlement's four uses ============

    /// @dev Whatever the split and whatever the amount, the four payments are exactly the accepted total and the
    /// rounding remainder is on the last use — never lost, never paid twice.
    function testFuzz_F2_TheFourUsesTakeExactlyWhatWasAccepted(
        uint16 a,
        uint16 b,
        uint16 c,
        uint256 seatSeed,
        uint256 priceSeed
    ) public {
        uint16[4] memory bps;
        bps[0] = uint16(bound(a, 0, 10_000));
        bps[1] = uint16(bound(b, 0, 10_000 - bps[0]));
        bps[2] = uint16(bound(c, 0, 10_000 - bps[0] - bps[1]));
        bps[3] = uint16(10_000 - bps[0] - bps[1] - bps[2]);
        uint256 count = bound(seatSeed, SOFT_CAP, SEATS_FOR_SALE);
        // The price is fuzzed as well, and deliberately not a round number: at a price divisible by 10,000 the
        // split never has a remainder, and the rule about where the remainder goes is never exercised at all.
        uint256 price = bound(priceSeed, 1, 1 ether);
        _freezeAt(price, bps, _rootFor(buyer, SEATS_FOR_SALE));

        vm.warp(sale.terms().saleStart);
        vm.prank(buyer);
        sale.subscribe{value: count * price}(count, SEATS_FOR_SALE, new bytes32[](0));
        uint256 accepted = count * price;

        vm.warp(sale.terms().saleEnd);
        sale.settle();

        uint256 assigned;
        for (uint256 i = 0; i < 3; i++) {
            uint256 expected = (accepted * bps[i]) / 10_000;
            assertEq(sale.useOwedOf(i), expected, "F2 a use is assigned its own share, rounded down");
            assigned += expected;
        }
        assertEq(sale.useOwedOf(3), accepted - assigned, "F2 the remainder is on the last use");
        assertEq(sale.useOwedOf(0) + sale.useOwedOf(1) + sale.useOwedOf(2) + sale.useOwedOf(3), accepted, "F2 exactly");
        assertEq(escrow.acceptedUnpaid(), accepted, "F2 and all of it is still in the escrow");
        // Taking every line empties the escrow to the wei.
        for (uint256 i = 0; i < 4; i++) {
            if (sale.useOwedOf(i) > 0) sale.withdrawUse(i);
        }
        assertEq(uses[0].balance + uses[1].balance + uses[2].balance + uses[3].balance, accepted, "F2 exactly");
        assertEq(address(escrow).balance, 0, "F2 the escrow keeps nothing back");
        assertEq(escrow.accepted(), accepted, "F2 what was accepted is what arrived");
    }

    // ============ F3: the eligibility proof ============

    /// @dev Every leaf of a random tree verifies with the proof the builder gives it, and a changed leaf, a
    /// changed proof element or a changed root does not.
    function testFuzz_F3_AProofVerifiesForItsOwnLeafAndNothingElse(uint8 sizeSeed, uint256 indexSeed, uint256 salt)
        public
        pure
    {
        uint256 size = bound(sizeSeed, 1, 33);
        bytes32[] memory leaves = new bytes32[](size);
        for (uint256 i = 0; i < size; i++) {
            leaves[i] = keccak256(abi.encode(salt, i));
        }
        uint256 index = bound(indexSeed, 0, size - 1);
        (bytes32 root, bytes32[] memory proof) = MerkleLib.build(leaves, index);
        assertTrue(MerkleLib.verify(proof, root, leaves[index]), "F3 a leaf verifies under its own proof");
        assertFalse(MerkleLib.verify(proof, root, keccak256(abi.encode(leaves[index]))), "F3 a different leaf does not");
        assertFalse(MerkleLib.verify(proof, keccak256(abi.encode(root)), leaves[index]), "F3 a different root does not");
        if (proof.length > 0) {
            bytes32[] memory bent = proof;
            bent[proof.length - 1] = keccak256(abi.encode(bent[proof.length - 1]));
            assertFalse(MerkleLib.verify(bent, root, leaves[index]), "F3 a changed proof does not");
        }
    }

    /// @dev The same five subjects give the same root in Solidity and in the TypeScript eligibility service. A
    /// fixed vector, so the two halves of the sale's eligibility cannot drift apart unnoticed.
    function test_F3_TheSolidityAndTypeScriptRootsAgree() public pure {
        uint256[5] memory caps = [uint256(400), 350, 300, 200, 100];
        bytes32[] memory leaves = new bytes32[](5);
        for (uint256 i = 0; i < 5; i++) {
            leaves[i] = keccak256(abi.encode(address(uint160(0xAC0000 + i + 1)), caps[i]));
        }
        assertEq(MerkleLib.rootOf(leaves), TS_PARITY_ROOT, "F3 Solidity and TypeScript agree on the root");
    }

    // ============ F4: the epoch calendar ============

    function testFuzz_F4_TheEpochCalendarIsAPartitionOfTime(uint64 epochSeed, uint256 offsetSeed) public view {
        uint64 epochId = uint64(bound(epochSeed, 1, 100_000));
        uint256 start = epochs.epochStart(epochId);
        uint256 end = epochs.epochEnd(epochId);
        assertEq(epochs.epochAt(start), epochId, "F4 an epoch contains its own start");
        assertEq(epochs.epochAt(end - 1), epochId, "F4 and its last second");
        assertEq(epochs.epochAt(end), epochId + 1, "F4 the next second is the next epoch");
        assertEq(end, epochs.epochStart(epochId + 1), "F4 no gap and no overlap between epochs");
        uint256 inside = bound(offsetSeed, 0, EPOCH_LENGTH - 1);
        assertEq(epochs.epochAt(start + inside), epochId, "F4 every second in the window belongs to the epoch");
        assertEq(epochs.epochAt(epochs.T0() - 1), 0, "F4 time before the calendar belongs to no epoch");
    }

    // ============ F5: seat power is an integral ============

    /// @dev Over a random set of intervals, the stored power is exactly the hand-summed integral: every second
    /// counted once, at the rate that applied to it. Withdrawing changes no rate, so it adds no interval.
    function testFuzz_F5_SeatPowerIsTheIntegralOfEarningSeats(uint32 d1, uint32 d2, uint32 d3, uint16 exitSeed) public {
        uint256 bought = 400;
        uint256 id = _aClaimedAndActivePosition(bought);
        uint256 activatedAt = block.timestamp;
        uint256 expected;

        uint256 first = bound(d1, MIN_LOCK + 1, MIN_LOCK + 40 days);
        vm.warp(block.timestamp + first);
        expected += bought * first;

        uint256 leaving = bound(exitSeed, 1, bought);
        vm.prank(address(0xB0FE4));
        seats.requestExit(id, leaving);
        assertEq(power.positionPowerStored(id), expected, "F5 the interval before the request is closed at its rate");

        uint256 rate = bought - leaving;
        uint256 second = bound(d2, EXIT_COOLDOWN + 1, EXIT_COOLDOWN + 40 days);
        vm.warp(block.timestamp + second);
        expected += rate * second;

        uint256 beforeWithdraw = power.positionPower(id);
        seats.withdraw(id);
        assertEq(power.positionPower(id), beforeWithdraw, "F5 a withdrawal changes no rate, so it adds no power");

        uint256 third = bound(d3, 1, 40 days);
        vm.warp(block.timestamp + third);
        expected += rate * third;

        power.poke(id);
        assertEq(power.positionPowerStored(id), expected, "F5 every second counted once, at its own rate");
        assertEq(
            power.positionPowerStored(id),
            _epochSum(id, epochs.epochAt(block.timestamp)),
            "F5 the epoch parts sum to the whole"
        );
        assertLe(
            power.positionPowerStored(id), bought * (block.timestamp - activatedAt), "F5 never more than every seat"
        );
    }

    // ============ F6: the escrow's books ============

    /// @dev Whatever sequence of deposits, acceptances, uses and refunds it is driven through, the escrow's four
    /// numbers always describe the ETH it is holding.
    function testFuzz_F6_TheEscrowBooksAlwaysDescribeItsBalance(uint256 seed, uint8 steps) public {
        SaleEscrow book = new SaleEscrow(address(this));
        vm.deal(address(this), 10_000 ether);
        uint256 count = bound(steps, 1, 40);
        for (uint256 i = 0; i < count; i++) {
            uint256 draw = uint256(keccak256(abi.encode(seed, i)));
            uint256 kind = draw % 4;
            if (kind == 0) {
                book.deposit{value: bound(draw >> 8, 1, 10 ether)}(address(0xA11CE));
            } else if (kind == 1) {
                book.accept();
            } else if (kind == 2) {
                if (book.acceptedUnpaid() > 0) book.payUse(uses[0], bound(draw >> 8, 1, book.acceptedUnpaid()));
            } else if (book.refundable() > 0) {
                book.payRefund(address(0xA11CE), bound(draw >> 8, 1, book.refundable()));
            }
            assertEq(
                book.accepted() + book.refundable() + book.refunded(),
                book.received(),
                "F6 accepted + refundable + refunded == received"
            );
            assertEq(
                address(book).balance,
                book.acceptedUnpaid() + book.refundable(),
                "F6 the balance is what is still owed to a use or a subscriber"
            );
        }
    }

    receive() external payable {}

    // ============ helpers, each in its own frame ============

    function _principalOf(uint256 id) internal view returns (uint256) {
        SeatController.Position memory p = seats.positionOf(id);
        assertEq(p.principal, p.unwithdrawnSeats * K, "F1 principal == unwithdrawnSeats * K");
        return p.principal;
    }

    function _epochSum(uint256 id, uint64 lastEpoch) internal view returns (uint256 sum) {
        for (uint64 e = 1; e <= lastEpoch; e++) {
            sum += power.positionEpochPower(id, e);
        }
    }

    function _house(address owner) internal returns (uint256) {
        vm.prank(timelock);
        return registry.register(owner, false);
    }

    function _rootFor(address who, uint256 maxSeats) internal pure returns (bytes32) {
        return keccak256(abi.encode(who, maxSeats));
    }

    function _freeze(uint16[4] memory bps, bytes32 root) internal {
        _freezeAt(PRICE, bps, root);
    }

    function _freezeAt(uint256 price, uint16[4] memory bps, bytes32 root) internal {
        GenesisSale.Terms memory terms;
        terms.priceWeiPerSeat = price;
        terms.seatsForSale = SEATS_FOR_SALE;
        terms.softCapSeats = SOFT_CAP;
        terms.saleStart = uint64(block.timestamp + 1 days);
        terms.saleEnd = uint64(block.timestamp + 4 days);
        terms.settleBy = uint64(block.timestamp + 5 days);
        terms.activationTime = uint64(block.timestamp + 5 days);
        terms.eligibilityRoot = root;
        terms.termsHash = keccak256("k2-7-fuzz-terms");
        for (uint256 i = 0; i < 4; i++) {
            terms.uses[i] = GenesisSale.Use({to: uses[i], bps: bps[i]});
        }
        vm.prank(timelock);
        sale.freezeTerms(terms);
    }

    /// @dev A whole sale, up to one active position of `count` seats held by `buyer`.
    function _aClaimedAndActivePosition(uint256 count) internal returns (uint256 id) {
        _freeze([uint16(2_500), 2_500, 2_500, 2_500], _rootFor(buyer, SEATS_FOR_SALE));
        vm.warp(sale.terms().saleStart);
        vm.prank(buyer);
        sale.subscribe{value: count * PRICE}(count, SEATS_FOR_SALE, new bytes32[](0));
        vm.warp(sale.terms().saleEnd);
        sale.settle();
        vm.prank(buyer);
        sale.claim(1);
        id = 1;
        vm.warp(sale.terms().activationTime);
        seats.activate(id);
    }
}
