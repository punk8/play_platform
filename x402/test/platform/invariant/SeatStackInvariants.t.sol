// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {EpochManager} from "../../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../../src/platform/GenesisSale.sol";
import {HousePOTVault} from "../../../src/platform/HousePOTVault.sol";
import {HouseRegistry} from "../../../src/platform/HouseRegistry.sol";
import {SaleEscrow} from "../../../src/platform/SaleEscrow.sol";
import {SalePOTReserve} from "../../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../../src/platform/SeatPowerController.sol";
import {SeatStackHandler} from "./SeatStackHandler.sol";

/// @dev K2-7 domain D4 (P3-K2-TEST-DOMAINS-CONTRACT section 4): the identities of the K2 stack, asserted after
/// every call of a random sequence. The campaign runs with `fail_on_revert = true` because the handler catches
/// every contract revert itself; `afterInvariant` then checks that every refusal the stack produced was a named
/// error, so an arithmetic panic or a bare `require` cannot hide inside a green run.
contract SeatStackInvariants is StdInvariant, Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    EpochManager internal epochs;
    GenesisSale internal sale;
    SaleEscrow internal escrow;
    SeatPowerController internal power;
    HousePOTVault internal vault;
    SalePOTReserve internal reserve;
    SeatStackHandler internal handler;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal releaseSink = address(0x514E);
    address[4] internal uses = [address(0x11B0), address(0x2E5E), address(0xB011D), address(0x620)];
    address[5] internal actors;
    uint256[5] internal caps = [uint256(400), 350, 300, 200, 100];

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant SEATS_FOR_SALE = 1_200;
    uint256 internal constant SOFT_CAP = 300;
    uint256 internal constant PRICE = 0.1 ether;
    uint256 internal constant EPOCH_LENGTH = 2 days;
    uint256 internal constant MIN_LOCK = 5 days;
    uint256 internal constant EXIT_COOLDOWN = 2 days;
    uint256 internal constant ETH_EACH = 5_000 ether;
    uint256 internal constant POT_MINTED = SEATS_FOR_SALE * K;

    uint256 internal ethTotal;

    function setUp() public {
        vm.warp(1_800_000_000);
        for (uint256 i = 0; i < 5; i++) {
            actors[i] = address(uint160(0xAC0000 + i + 1));
        }
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats =
            new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, MIN_LOCK, EXIT_COOLDOWN);
        vault = seats.VAULT();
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

        pot.mint(address(reserve), POT_MINTED);

        handler = new SeatStackHandler(sale, power, [timelock, guardian, releaseSink], actors, caps);

        _freezeTerms();

        // Every account that can hold ETH is funded once, before the campaign; nothing is dealt during a run, so
        // the conservation sum stands against a constant.
        for (uint256 i = 0; i < 5; i++) {
            vm.deal(actors[i], ETH_EACH);
        }
        vm.deal(address(handler), ETH_EACH);
        ethTotal = ETH_EACH * 6;

        bytes4[] memory selectors = new bytes4[](13);
        selectors[0] = SeatStackHandler.warp.selector;
        selectors[1] = SeatStackHandler.subscribe.selector;
        selectors[2] = SeatStackHandler.settle.selector;
        selectors[3] = SeatStackHandler.claim.selector;
        selectors[4] = SeatStackHandler.refund.selector;
        selectors[5] = SeatStackHandler.activate.selector;
        selectors[6] = SeatStackHandler.requestExit.selector;
        selectors[7] = SeatStackHandler.withdraw.selector;
        selectors[8] = SeatStackHandler.poke.selector;
        selectors[9] = SeatStackHandler.releaseUnsold.selector;
        selectors[10] = SeatStackHandler.pauseLedger.selector;
        selectors[11] = SeatStackHandler.unpauseLedger.selector;
        selectors[12] = SeatStackHandler.withdrawUse.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @dev In its own frame: building a `Terms` and encoding it for the call needs most of a stack on its own.
    function _freezeTerms() internal {
        GenesisSale.Terms memory terms;
        terms.priceWeiPerSeat = PRICE;
        terms.seatsForSale = SEATS_FOR_SALE;
        terms.softCapSeats = SOFT_CAP;
        terms.saleStart = uint64(block.timestamp + 1 days);
        terms.saleEnd = uint64(block.timestamp + 4 days);
        terms.settleBy = uint64(block.timestamp + 5 days);
        terms.activationTime = uint64(block.timestamp + 5 days);
        terms.eligibilityRoot = handler.eligibilityRoot();
        terms.termsHash = keccak256("k2-7-invariant-terms");
        for (uint256 i = 0; i < 4; i++) {
            terms.uses[i] = GenesisSale.Use({to: uses[i], bps: 2_500});
        }
        vm.prank(timelock);
        sale.freezeTerms(terms);
    }

    // ---- one tiny frame per struct decode ----

    function _pos(uint256 id) internal view returns (SeatController.Position memory) {
        return seats.positionOf(id);
    }

    function _alloc(uint256 id) internal view returns (GenesisSale.Allocation memory) {
        return sale.allocationOf(id);
    }

    function _houseOwner(uint256 houseId) internal view returns (address) {
        return registry.houseOf(houseId).owner;
    }

    function _houseOf(uint256 id) internal view returns (uint256) {
        return _pos(id).houseId;
    }

    // ============ V1–V7: the seat ledger ============

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V1_capIsNeverPassed() public view {
        assertLe(seats.seatsAccountedFor(), N_CAP, "V1 everIssued + committedUnclaimed + reservedOpen <= N_cap");
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V2_V3_custodyCoversWhatItOwes() public view {
        assertGe(pot.balanceOf(address(vault)), vault.principalOutstanding(), "V2 vault cover");
        assertGe(pot.balanceOf(address(reserve)), reserve.unclaimedSalePOT(), "V3 reserve cover");
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V4_V5_V7_positionsAgreeWithTheLedger() public view {
        uint256 count = seats.positionCount();
        uint256 principalSum;
        uint256 seatSum;
        for (uint256 id = 1; id <= count; id++) {
            SeatController.Position memory p = _pos(id);
            assertEq(p.principal, p.unwithdrawnSeats * K, "V4 principal == unwithdrawnSeats * K");
            principalSum += p.principal;
            seatSum += p.seats;
        }
        assertEq(principalSum, vault.principalOutstanding(), "V5 sum of principal == outstanding");
        assertEq(seatSum, seats.everIssued(), "V7 everIssued == sum of position seats");
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V6_reserveMatchesWhatIsOwed() public view {
        assertEq(reserve.unclaimedSalePOT(), seats.committedUnclaimed() * K, "V6 unclaimed == committed * K");
    }

    // ============ V8–V9: the sale ============

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V8_escrowBooksDescribeItsBalance() public view {
        assertEq(
            escrow.accepted() + escrow.refundable() + escrow.refunded(),
            escrow.received(),
            "V8 accepted + refundable + refunded == received"
        );
        assertEq(
            address(escrow).balance, escrow.acceptedUnpaid() + escrow.refundable(), "V8 balance == unpaid + refundable"
        );
        // V19: what the four uses are still owed is exactly what the escrow has accepted and not yet paid out.
        uint256 owed;
        for (uint256 i = 0; i < 4; i++) {
            owed += sale.useOwedOf(i);
        }
        assertEq(owed, escrow.acceptedUnpaid(), "V19 the four uses account for every accepted wei not yet paid");
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V9_V17_V18_allocationsAgreeWithTheSale() public view {
        uint256 count = sale.allocationCount();
        uint256 paidSum;
        uint256 seatSum;
        for (uint256 id = 1; id <= count; id++) {
            GenesisSale.Allocation memory a = _alloc(id);
            assertFalse(a.claimed && a.refunded, "V17 an allocation is never both claimed and refunded");
            paidSum += a.paid;
            seatSum += a.seats;
        }
        assertEq(paidSum, escrow.received(), "V9 received == sum of allocation payments");
        assertEq(seatSum, sale.seatsSold(), "V9 seatsSold == sum of allocation seats");
        assertLe(sale.seatsSold(), SEATS_FOR_SALE, "V9 never more seats than the sale holds");
        for (uint256 i = 0; i < 5; i++) {
            assertLe(sale.seatsOf(actors[i]), caps[i], "V18 a subject never passes its cap in the list");
        }
    }

    // ============ V10–V11: nothing is created and nothing is lost ============

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V10_potIsConserved() public view {
        uint256 total = pot.balanceOf(address(vault)) + pot.balanceOf(address(reserve)) + pot.balanceOf(releaseSink);
        for (uint256 i = 0; i < 5; i++) {
            total += pot.balanceOf(actors[i]);
        }
        assertEq(total, POT_MINTED, "V10 every POT minted is still somewhere we named");
        assertEq(pot.totalSupply(), POT_MINTED, "V10 no POT was minted or burned");
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V11_ethIsConserved() public view {
        uint256 total = address(escrow).balance + address(handler).balance + address(sale).balance;
        for (uint256 i = 0; i < 5; i++) {
            total += actors[i].balance;
        }
        for (uint256 i = 0; i < 4; i++) {
            total += uses[i].balance;
        }
        assertEq(total, ethTotal, "V11 every wei is still somewhere we named");
        assertEq(address(sale).balance, 0, "V11 the sale contract itself never holds ETH");
    }

    // ============ V12–V15: seat power and the state machine ============

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V12_seatPowerNeverFalls() public view {
        uint256 count = seats.positionCount();
        for (uint256 id = 1; id <= count; id++) {
            assertGe(power.positionPowerStored(id), handler.powerHighWater(id), "V12 stored seat power never falls");
            SeatController.Position memory p = _pos(id);
            if (p.activatedAt != 0) {
                assertLe(
                    power.positionPower(id),
                    p.seats * (block.timestamp - p.activatedAt),
                    "V12 never more than every seat for every second since activation"
                );
            } else {
                assertEq(power.positionPower(id), 0, "V12 a position that never activated earned nothing");
            }
        }
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V13a_positionEpochsSumToTheStoredPower() public view {
        uint256 count = seats.positionCount();
        uint64 lastEpoch = epochs.epochAt(block.timestamp);
        for (uint256 id = 1; id <= count; id++) {
            assertEq(_positionEpochSum(id, lastEpoch), power.positionPowerStored(id), "V13 position epochs sum");
        }
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V13b_positionsSumToTheEpoch() public view {
        uint256 count = seats.positionCount();
        uint64 lastEpoch = epochs.epochAt(block.timestamp);
        for (uint64 e = 1; e <= lastEpoch; e++) {
            uint256 sum;
            for (uint256 id = 1; id <= count; id++) {
                sum += power.positionEpochPower(id, e);
            }
            assertEq(sum, power.epochPower(e), "V13 the positions of an epoch sum to the epoch");
        }
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V13c_positionsSumToTheirHouse() public view {
        uint256 houseCount = registry.houseCount();
        uint256 count = seats.positionCount();
        for (uint256 h = 1; h <= houseCount; h++) {
            uint256 sum;
            for (uint256 id = 1; id <= count; id++) {
                if (_houseOf(id) == h) sum += power.positionPowerStored(id);
            }
            assertEq(sum, power.housePowerStored(h), "V13 a house's positions sum to its stored power");
        }
    }

    function _positionEpochSum(uint256 id, uint64 lastEpoch) internal view returns (uint256 sum) {
        for (uint64 e = 1; e <= lastEpoch; e++) {
            sum += power.positionEpochPower(id, e);
        }
    }

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V14_V15_theStateMachineHolds() public view {
        uint256 count = seats.positionCount();
        for (uint256 id = 1; id <= count; id++) {
            SeatController.Position memory p = _pos(id);
            assertLe(p.exitingSeats, p.unwithdrawnSeats, "V14 never more seats leaving than the position holds");
            assertLe(p.unwithdrawnSeats, p.seats, "V14 never more seats held than the position was created with");
            assertEq(p.state == SeatController.State.Closed, p.unwithdrawnSeats == 0, "V15 closed exactly when empty");
            assertEq(p.state == SeatController.State.Pending, p.activatedAt == 0, "V15 pending exactly until activated");
            if (p.state == SeatController.State.Pending || p.state == SeatController.State.Closed) {
                assertEq(seats.eligibleSeats(id), 0, "V14 a pending or closed position earns nothing");
            } else {
                assertEq(seats.eligibleSeats(id), p.unwithdrawnSeats - p.exitingSeats, "V14 earning seats");
            }
        }
    }

    // ============ V16: one House, one Charter ============

    /// forge-config: default.invariant.runs = 192
    /// forge-config: default.invariant.depth = 120
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_V16_oneHouseOneCharter() public view {
        uint256 houseCount = registry.houseCount();
        for (uint256 h = 1; h <= houseCount; h++) {
            address owner = _houseOwner(h);
            assertTrue(owner != address(0), "V16 a registered house has an owner");
            assertEq(registry.houseIdOf(owner), h, "V16 one house per address");
            assertEq(charter.ownerOf(h), owner, "V16 the Charter is held by the House owner");
            assertEq(charter.balanceOf(owner), 1, "V16 exactly one Charter per owner");
        }
    }

    // ============ the campaign is not vacuous ============

    /// @dev A green invariant run proves nothing if every call in it was refused on the first line. These two
    /// tests drive the handler deliberately, assert that each action it offers really does succeed, and check
    /// every invariant after every step — so the campaign above is known to be exploring a live system.
    function test_K27a_TheHandlerReachesTheWholeSuccessfulLifecycle() public {
        // The list these five actors are in is the one the TypeScript eligibility service builds (K2-7 F3).
        assertEq(
            handler.eligibilityRoot(),
            0x76048a8763f95fabce0c99be50841ddb5b2a7c88c2655ed30be38b633e7ab67a,
            "the harness subscribes against the service's own root"
        );
        _warpTo(sale.terms().saleStart + 1);
        _step();
        uint256 before = actors[0].balance;
        handler.subscribe(0, 400);
        handler.subscribe(1, 300);
        _step();
        assertEq(sale.seatsSold(), 700, "both subscriptions landed");
        assertEq(actors[0].balance, before - 400 * PRICE, "the subscriber's own ETH paid for it");

        _warpTo(sale.terms().saleEnd + 1);
        handler.settle();
        _step();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled), "past the soft cap, the sale settles");

        handler.claim(1);
        handler.claim(2);
        _step();
        assertEq(seats.positionCount(), 2, "each allocation became a position");
        assertEq(registry.houseCount(), 2, "and each subscriber has a House");

        handler.releaseUnsold(1);
        handler.withdrawUse(0);
        _step();
        assertEq(uses[0].balance, 700 * PRICE * 2_500 / 10_000, "a use takes its own share when someone asks");

        _warpTo(sale.terms().activationTime + 1);
        handler.activate(1);
        handler.activate(2);
        _step();
        // Seat power is an integral: it is zero in the second a position opens, and grows from there.
        assertEq(power.positionPower(1), 0, "nothing has passed yet");
        handler.warp(1 days);
        handler.poke(1);
        _step();
        assertEq(power.positionPowerStored(1), 400 * 1 days, "every seat, for every second since activation");

        _warpTo(block.timestamp + MIN_LOCK + 1);
        handler.requestExit(1, 100);
        _step();
        assertEq(seats.eligibleSeats(1), 300, "the seats leaving stop earning at once");

        _warpTo(block.timestamp + EXIT_COOLDOWN + 1);
        handler.withdraw(1);
        _step();
        assertEq(pot.balanceOf(actors[0]), 100 * K, "the principal came back as POT");

        handler.pauseLedger();
        _step();
        handler.unpauseLedger();
        _step();

        bytes32[13] memory names = handler.actionNames();
        for (uint256 i = 0; i < names.length; i++) {
            if (names[i] == "refund") continue; // a settled sale has nothing to refund: the other test covers it
            assertGt(handler.ok(names[i]), 0, string.concat("never succeeded: ", _name(names[i])));
        }
    }

    function test_K27b_TheHandlerReachesAFailedSaleAndItsRefunds() public {
        _warpTo(sale.terms().saleStart + 1);
        handler.subscribe(4, 100);
        _step();
        assertLt(sale.seatsSold(), SOFT_CAP, "below the soft cap");

        _warpTo(sale.terms().saleEnd + 1);
        handler.settle();
        _step();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Failed), "the sale did not reach its floor");

        uint256 before = actors[4].balance;
        handler.refund(1);
        _step();
        assertGt(handler.ok("refund"), 0, "the refund succeeded");
        assertEq(actors[4].balance, before + 100 * PRICE, "every wei went back to its own subscriber");
        assertEq(address(escrow).balance, 0, "and the escrow is empty");
        assertEq(seats.reservedOpen(), 0, "the seats went back to the ledger");
        // With nothing owed and nothing reserved, the whole sale principal is spare again.
        handler.releaseUnsold(POT_MINTED);
        _step();
        assertEq(pot.balanceOf(releaseSink), POT_MINTED, "a failed sale returns its principal to inventory");
    }

    /// @dev Every invariant, after every step of a scripted run.
    function _step() internal view {
        invariant_V1_capIsNeverPassed();
        invariant_V2_V3_custodyCoversWhatItOwes();
        invariant_V4_V5_V7_positionsAgreeWithTheLedger();
        invariant_V6_reserveMatchesWhatIsOwed();
        invariant_V8_escrowBooksDescribeItsBalance();
        invariant_V9_V17_V18_allocationsAgreeWithTheSale();
        invariant_V10_potIsConserved();
        invariant_V11_ethIsConserved();
        invariant_V12_seatPowerNeverFalls();
        invariant_V13a_positionEpochsSumToTheStoredPower();
        invariant_V13b_positionsSumToTheEpoch();
        invariant_V13c_positionsSumToTheirHouse();
        invariant_V14_V15_theStateMachineHolds();
        invariant_V16_oneHouseOneCharter();
    }

    /// @dev The handler moves time in steps of at most two days, so a long jump is several of its own warps.
    function _warpTo(uint256 target) internal {
        while (block.timestamp + 2 days < target) {
            handler.warp(2 days);
        }
        if (block.timestamp < target) handler.warp(target - block.timestamp);
    }

    function _name(bytes32 value) internal pure returns (string memory) {
        bytes memory out = new bytes(32);
        uint256 length;
        for (uint256 i = 0; i < 32; i++) {
            if (value[i] == 0) break;
            out[i] = value[i];
            length++;
        }
        bytes memory trimmed = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            trimmed[i] = out[i];
        }
        return string(trimmed);
    }

    // ============ the campaign itself ============

    /// @dev Every refusal the stack produced must be a named error of one of its own contracts. A panic
    /// (`0x4e487b71` — an overflow, a division by zero, an out-of-range index) or an empty revert is not in the
    /// list, so it fails the run rather than being counted as "the call reverted, as expected".
    function afterInvariant() public view {
        bytes4[] memory allowed = _allowedReverts();
        uint256 count = handler.seenCount();
        for (uint256 i = 0; i < count; i++) {
            bytes4 selector = handler.seen(i);
            bool found;
            for (uint256 j = 0; j < allowed.length; j++) {
                if (allowed[j] == selector) {
                    found = true;
                    break;
                }
            }
            assertTrue(found, string.concat("an unnamed revert escaped the stack: ", vm.toString(bytes32(selector))));
        }
        // A real sequence that achieved nothing is a vacuous campaign and fails here. A replay of one
        // persisted call is not a campaign, so it is not judged as one.
        if (handler.totalAttempts() >= 20) {
            assertGt(handler.totalOk(), 0, "the campaign achieved nothing: every call was refused");
        }
    }

    function _allowedReverts() internal pure returns (bytes4[] memory list) {
        list = new bytes4[](30);
        uint256 i;
        // GenesisSale
        list[i++] = GenesisSale.WrongState.selector;
        list[i++] = GenesisSale.NotOpen.selector;
        list[i++] = GenesisSale.SaleNotOver.selector;
        list[i++] = GenesisSale.InvalidSeatCount.selector;
        list[i++] = GenesisSale.WrongPayment.selector;
        list[i++] = GenesisSale.EligibilityRequired.selector;
        list[i++] = GenesisSale.NotEligible.selector;
        list[i++] = GenesisSale.OverSubjectCap.selector;
        list[i++] = GenesisSale.SoldOut.selector;
        list[i++] = GenesisSale.UnknownAllocation.selector;
        list[i++] = GenesisSale.NotSubscriber.selector;
        list[i++] = GenesisSale.AlreadyClaimed.selector;
        list[i++] = GenesisSale.AlreadyRefunded.selector;
        list[i++] = GenesisSale.TransferFailed.selector;
        list[i++] = GenesisSale.NothingOwed.selector;
        list[i++] = GenesisSale.UnknownUse.selector;
        // SeatController
        list[i++] = SeatController.SeatCapExceeded.selector;
        list[i++] = SeatController.NotReserved.selector;
        list[i++] = SeatController.NotCommitted.selector;
        list[i++] = SeatController.UnknownPosition.selector;
        list[i++] = SeatController.NotYetActive.selector;
        list[i++] = SeatController.NotHouseOwner.selector;
        list[i++] = SeatController.LockNotOver.selector;
        list[i++] = SeatController.ExitPending.selector;
        list[i++] = SeatController.CooldownNotOver.selector;
        list[i++] = SeatController.TooManySeats.selector;
        list[i++] = SeatController.NothingToWithdraw.selector;
        // the custody contracts and OpenZeppelin
        list[i++] = SalePOTReserve.NotSpare.selector;
        list[i++] = Pausable.EnforcedPause.selector;
        list[i++] = Pausable.ExpectedPause.selector;
        require(i == list.length, "allowlist length");
    }
}
