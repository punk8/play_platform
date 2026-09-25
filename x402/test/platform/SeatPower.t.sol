// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {SeatController} from "../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../src/platform/SeatPowerController.sol";
import {ISeatPowerHook} from "../../src/platform/interfaces/ISeatPowerHook.sol";

/// @dev K2-5 (P3-SEAT-POWER-CONTRACT): seat power as the integral of the seats that were earning, over half-open
/// intervals, split at the epoch edges; a permissionless poke; and an eligibility version an epoch cannot mix.
contract SeatPowerTest is Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    EpochManager internal epochs;
    SeatPowerController internal power;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal sale = address(0x5A1E);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant L = 180 days;
    uint256 internal constant T_EXIT = 30 days;
    uint256 internal constant EPOCH = 30 days;

    uint256 internal t0;
    uint256 internal aliceHouse;
    uint256 internal bobHouse;
    bytes32 internal adminRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        t0 = block.timestamp;
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats = new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        epochs = new EpochManager(t0, EPOCH, 3);
        power = new SeatPowerController(timelock, seats, epochs);
        bytes32 saleRole = seats.SALE_ROLE();
        bytes32 registrarRole = registry.REGISTRAR_ROLE();
        adminRole = power.DEFAULT_ADMIN_ROLE();
        vm.startPrank(timelock);
        seats.grantRole(saleRole, sale);
        registry.grantRole(registrarRole, sale);
        seats.setSeatPowerHook(power);
        vm.stopPrank();
        vm.startPrank(sale);
        aliceHouse = registry.register(alice, true);
        bobHouse = registry.register(bob, true);
        vm.stopPrank();
        pot.mint(address(seats.RESERVE()), 5_000 * K);
    }

    function _position(uint256 houseId, uint256 count) internal returns (uint256 id) {
        vm.startPrank(sale);
        seats.reserveSeats(count);
        seats.commitSeats(count);
        id = seats.createPosition(houseId, count, uint64(block.timestamp));
        vm.stopPrank();
    }

    function _activate(uint256 id) internal {
        seats.activate(id);
    }

    /// @dev forge 1.8 deployCode trap.
    function deployPower(address timelock_, SeatController seats_, EpochManager epochs_)
        external
        returns (SeatPowerController)
    {
        return new SeatPowerController(timelock_, seats_, epochs_);
    }

    function test_SP01_ConstructorGuards() public {
        vm.expectRevert(SeatPowerController.ZeroAddress.selector);
        this.deployPower(address(0), seats, epochs);
        vm.expectRevert(SeatPowerController.ZeroAddress.selector);
        this.deployPower(timelock, SeatController(address(0)), epochs);
        vm.expectRevert(SeatPowerController.ZeroAddress.selector);
        this.deployPower(timelock, seats, EpochManager(address(0)));
        SeatPowerController fresh = this.deployPower(timelock, seats, epochs);
        assertEq(address(fresh.SEATS()), address(seats));
        assertTrue(fresh.hasRole(adminRole, timelock));
        assertEq(fresh.eligibilityVersion(), 0, "no attestation set, no version");
        // Only the ledger may checkpoint.
        vm.expectRevert(abi.encodeWithSelector(SeatPowerController.NotTheSeatLedger.selector, address(this)));
        fresh.checkpoint(1, 5);
    }

    function test_SP02_ActivationStartsTheClockAndNothingAccruesBefore() public {
        uint256 id = _position(aliceHouse, 10);
        // A pending position earns nothing, however long it waits.
        vm.warp(t0 + 5 days);
        assertEq(power.positionPower(id), 0);
        power.poke(id);
        assertEq(power.positionPower(id), 0, "a poke on a pending position accrues nothing");
        _activate(id);
        vm.warp(t0 + 6 days);
        // The open tail is read live from the ledger: ten seats for one day.
        assertEq(power.positionPower(id), 10 * 1 days);
        assertEq(power.housePower(aliceHouse), 10 * 1 days);
    }

    function test_SP03_TheHookAccruesTheIntervalThatJustEnded() public {
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        vm.warp(t0 + L + 1);
        uint256 activeFor = L + 1;
        // Requesting an exit for four seats checkpoints the full ten first, then drops the rate to six.
        vm.prank(alice);
        seats.requestExit(id, 4);
        assertEq(power.positionPowerStored(id), 10 * activeFor, "the closed interval is stored at the old rate");
        assertEq(power.positionPower(id), 10 * activeFor, "the tail is empty at the moment of the change");
        vm.warp(block.timestamp + 10 days);
        assertEq(power.positionPower(id), 10 * activeFor + 6 * 10 days, "the tail runs at the new rate");
        // Withdrawing changes no earning seats, so it adds nothing and takes nothing away.
        vm.warp(block.timestamp + T_EXIT);
        uint256 beforeWithdraw = power.positionPower(id);
        vm.prank(alice);
        seats.withdraw(id);
        assertEq(power.positionPower(id), beforeWithdraw, "a withdrawal is not a change in earning seats");
        vm.warp(block.timestamp + 1 days);
        assertEq(power.positionPower(id), beforeWithdraw + 6 * 1 days);
    }

    function test_SP04_AnIntervalIsSplitAtTheEpochEdges() public {
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        // Run for two and a half epochs, then close the interval.
        vm.warp(t0 + EPOCH * 2 + EPOCH / 2);
        power.poke(id);
        assertEq(power.positionEpochPower(id, 1), 10 * EPOCH);
        assertEq(power.positionEpochPower(id, 2), 10 * EPOCH);
        assertEq(power.positionEpochPower(id, 3), 10 * (EPOCH / 2));
        assertEq(power.positionEpochPower(id, 4), 0, "an epoch it never reached gets nothing");
        // Every second is in exactly one epoch, and the parts add up to the whole.
        uint256 sum;
        for (uint64 e = 1; e <= 4; e++) {
            sum += power.positionEpochPower(id, e);
        }
        assertEq(sum, power.positionPowerStored(id));
        assertEq(sum, 10 * (EPOCH * 2 + EPOCH / 2));
        // The epoch totals carry the same figures.
        assertEq(power.epochPower(1), 10 * EPOCH);
        assertEq(power.houseEpochPower(aliceHouse, 3), 10 * (EPOCH / 2));
    }

    function test_SP05_PokeIsPermissionlessIdempotentAndChangesNoRate() public {
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        vm.warp(t0 + 3 days);
        vm.prank(bob);
        power.poke(id);
        uint256 stored = power.positionPowerStored(id);
        assertEq(stored, 10 * 3 days);
        // Poking again in the same second adds nothing.
        vm.prank(bob);
        power.poke(id);
        assertEq(power.positionPowerStored(id), stored);
        assertEq(power.checkpointedThrough(id), block.timestamp);
        // And the rate is untouched: another day still earns ten.
        vm.warp(block.timestamp + 1 days);
        assertEq(power.positionPower(id), stored + 10 * 1 days);
        // An unknown position is refused rather than silently counted.
        vm.expectRevert(abi.encodeWithSelector(SeatController.UnknownPosition.selector, uint256(99)));
        power.poke(99);
    }

    function test_SP06_HousesAndEpochsAddUpAcrossPositions() public {
        uint256 first = _position(aliceHouse, 10);
        uint256 second = _position(aliceHouse, 5);
        uint256 third = _position(bobHouse, 20);
        _activate(first);
        _activate(second);
        _activate(third);
        vm.warp(t0 + EPOCH + 10 days);
        uint256[] memory ids = new uint256[](3);
        (ids[0], ids[1], ids[2]) = (first, second, third);
        power.pokeMany(ids);
        assertEq(power.housePower(aliceHouse), (10 + 5) * (EPOCH + 10 days));
        assertEq(power.housePower(bobHouse), 20 * (EPOCH + 10 days));
        assertEq(power.epochPower(1), 35 * EPOCH);
        assertEq(power.epochPower(2), 35 * 10 days);
        assertEq(
            power.houseEpochPower(aliceHouse, 1) + power.houseEpochPower(bobHouse, 1),
            power.epochPower(1),
            "the epoch total is the sum of its houses"
        );
        assertEq(
            power.positionEpochPower(first, 1) + power.positionEpochPower(second, 1),
            power.houseEpochPower(aliceHouse, 1),
            "a house total is the sum of its positions"
        );
    }

    function test_SP07_AnEpochIsFinalOnlyWhenEveryPositionHasPassedIt() public {
        uint256 first = _position(aliceHouse, 10);
        uint256 second = _position(bobHouse, 20);
        _activate(first);
        _activate(second);
        vm.warp(t0 + EPOCH + 1);
        // Epoch 1 has closed, but nothing has been accrued into storage yet.
        assertEq(power.epochPower(1), 0);
        assertFalse(power.isEpochSettled(1, 2), "a reader is told, not reassured");
        power.poke(first);
        assertFalse(power.isEpochSettled(1, 2), "one position is still behind");
        power.poke(second);
        assertTrue(power.isEpochSettled(1, 2));
        assertEq(power.epochPower(1), 30 * EPOCH);
        // An epoch that has not closed is never settled, however much has been poked.
        assertFalse(power.isEpochSettled(2, 2));
    }

    function test_SP08_TheEligibilityVersionIsRecordedAndAnEpochCannotMixTwo() public {
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        assertEq(power.eligibilityVersion(), 0);
        vm.prank(timelock);
        power.setEligibility(keccak256("attestations-v1"), keccak256("eligibility-rules-v1"));
        assertEq(power.eligibilityVersion(), 1);
        vm.warp(t0 + 10 days);
        power.poke(id);
        assertEq(power.epochEligibilityVersion(1), 1, "the epoch records the version in force when it accrued");
        assertFalse(power.epochVersionMixed(1));
        // Changing the rules part-way through an epoch is allowed, but the epoch is flagged for ever.
        vm.prank(timelock);
        power.setEligibility(keccak256("attestations-v2"), keccak256("eligibility-rules-v2"));
        vm.warp(t0 + 20 days);
        power.poke(id);
        assertEq(power.eligibilityVersion(), 2);
        assertTrue(power.epochVersionMixed(1), "a distribution can never quietly mix two rule sets");
        assertEq(power.epochEligibilityVersion(1), 1, "the first version stays on the record");
        // A later epoch starts clean under the current version.
        vm.warp(t0 + EPOCH + 1 days);
        power.poke(id);
        assertEq(power.epochEligibilityVersion(2), 2);
        assertFalse(power.epochVersionMixed(2));
        // Only the Timelock, and never an empty root.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        vm.prank(alice);
        power.setEligibility(keccak256("x"), keccak256("y"));
        vm.expectRevert(SeatPowerController.InvalidEligibility.selector);
        vm.prank(timelock);
        power.setEligibility(bytes32(0), keccak256("y"));
    }

    function test_SP09_NoAdminPathCanEditSeatPower() public {
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        vm.warp(t0 + 5 days);
        power.poke(id);
        uint256 stored = power.positionPowerStored(id);
        // The only writers are the ledger's hook and the permissionless poke; the Timelock has neither.
        vm.startPrank(timelock);
        vm.expectRevert(abi.encodeWithSelector(SeatPowerController.NotTheSeatLedger.selector, timelock));
        power.checkpoint(id, 1_000_000);
        power.setEligibility(keccak256("a"), keccak256("b"));
        vm.stopPrank();
        assertEq(power.positionPowerStored(id), stored, "nothing an admin can do changes a stored figure");
    }

    function test_SP10b_PokingAPendingPositionIsCheapAndCannotBeUsedToBurnGas() public {
        // Without the "not yet earning" guard, a pending position's interval would start at timestamp zero and
        // the accrual would walk every epoch since then — hundreds of iterations for nothing. The guard is what
        // keeps a permissionless call cheap, so the cost is asserted, not assumed.
        uint256 id = _position(aliceHouse, 10);
        vm.warp(t0 + 5 days);
        uint256 before = gasleft();
        power.poke(id);
        uint256 used = before - gasleft();
        assertLt(used, 90_000, "poking a position that has not started earning walks no epochs");
        assertEq(power.positionPowerStored(id), 0);
    }

    function test_SP11_TimeBeforeTheCalendarStartsIsNotSeatPower() public {
        // A calendar that begins after the seat ledger: a position can be active before epoch 1 exists.
        EpochManager later = new EpochManager(t0 + 20 days, EPOCH, 3);
        SeatPowerController shifted = new SeatPowerController(timelock, seats, later);
        vm.prank(timelock);
        seats.setSeatPowerHook(shifted);
        uint256 id = _position(aliceHouse, 10);
        _activate(id);
        // Ten days pass entirely before the calendar starts.
        vm.warp(t0 + 10 days);
        shifted.poke(id);
        assertEq(shifted.positionPowerStored(id), 0, "time before epoch 1 belongs to no epoch");
        assertEq(shifted.epochPower(1), 0);
        // An interval that straddles the calendar's start counts only the part inside it.
        vm.warp(t0 + 25 days);
        shifted.poke(id);
        assertEq(shifted.positionEpochPower(id, 1), 10 * 5 days, "only the five days inside epoch 1");
        assertEq(shifted.positionPowerStored(id), 10 * 5 days);
        assertEq(shifted.epochPower(1), 10 * 5 days);
    }

    function test_SP12_AnEpochThatHasNotClosedIsNeverSettledEvenWithNoPositions() public {
        // With nothing to fall behind, only the clock decides — an open epoch must still read as unsettled.
        assertFalse(power.isEpochSettled(5, 0), "an epoch that has not closed cannot be settled");
        assertFalse(power.isEpochSettled(1, 0), "and neither can the one running now");
        vm.warp(t0 + EPOCH + 1);
        assertTrue(power.isEpochSettled(1, 0), "a closed epoch with no positions is settled and empty");
        assertEq(power.epochPower(1), 0);
    }

    /// @dev The open tail when a position has never been checkpointed at all. The ledger normally checkpoints at
    /// activation, so this needs the hook to have been unset then and named afterwards — which is exactly what a
    /// later deployment of this contract against a running ledger would look like.
    function test_SP13_APositionActivatedWithNoHookStillEarnsFromItsActivation() public {
        vm.prank(timelock);
        seats.setSeatPowerHook(ISeatPowerHook(address(0)));
        uint256 id = _position(aliceHouse, 100);
        _activate(id);
        vm.prank(timelock);
        seats.setSeatPowerHook(power);
        assertEq(power.checkpointedThrough(id), 0, "nothing was ever checkpointed for it");
        vm.warp(block.timestamp + 5 days);
        // The tail is read from the activation moment, not from zero: no time before it is ever counted.
        assertEq(power.positionPower(id), 100 * 5 days, "the tail starts at activation");
        power.poke(id);
        assertEq(power.positionPowerStored(id), 100 * 5 days, "and the first poke stores exactly that");
    }

    function testFuzz_SP10_EverySecondIsCountedOnceAtOneRate(uint8 stepCount, uint256 seed) public {
        uint256 steps = uint256(stepCount) % 8 + 2;
        uint256 id = _position(aliceHouse, 40);
        _activate(id);
        uint256 state = seed;
        uint256 expected;
        uint256 rate = 40;
        uint256 lastChange = block.timestamp;
        for (uint256 i = 0; i < steps; i++) {
            state = uint256(keccak256(abi.encode(state, i)));
            uint256 jump = state % (12 days) + 1 hours;
            vm.warp(block.timestamp + jump);
            if (i > 0 && (state >> 8) % 3 == 0) power.poke(id);
            // After the minimum lock, take some seats out of the running rate.
            SeatController.Position memory p = seats.positionOf(id);
            if (
                block.timestamp >= p.minLockEnd && p.exitingSeats == 0 && p.unwithdrawnSeats > 1
                    && (state >> 16) % 2 == 0
            ) {
                uint256 out = (state >> 24) % (p.unwithdrawnSeats - 1) + 1;
                expected += rate * (block.timestamp - lastChange);
                lastChange = block.timestamp;
                rate -= out;
                vm.prank(alice);
                seats.requestExit(id, out);
                assertEq(power.positionPowerStored(id), expected, "the hook closed the interval at the old rate");
            }
            if (p.exitingSeats > 0 && block.timestamp >= p.exitReadyAt) seats.withdraw(id);
        }
        uint256 total = expected + rate * (block.timestamp - lastChange);
        assertEq(power.positionPower(id), total, "the whole interval, at the rates the ledger stated");
        power.poke(id);
        assertEq(power.positionPowerStored(id), total);
        // The epochs partition it exactly.
        uint256 sum;
        for (uint64 e = 1; e <= epochs.epochAt(block.timestamp) + 1; e++) {
            sum += power.positionEpochPower(id, e);
        }
        assertEq(sum, total, "no second is counted twice or lost");
    }
}
