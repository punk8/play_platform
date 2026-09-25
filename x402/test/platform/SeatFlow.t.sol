// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {HousePOTVault} from "../../src/platform/HousePOTVault.sol";
import {SalePOTReserve} from "../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../src/platform/SeatController.sol";
import {ISeatPowerHook} from "../../src/platform/interfaces/ISeatPowerHook.sol";

/// @dev Records what the controller checkpoints, so the tests can prove the hook is called before the change.
contract RecordingHook is ISeatPowerHook {
    // solhint-disable-next-line
    struct Call {
        uint256 positionId;
        uint256 eligibleBefore;
        uint256 at;
    }

    Call[] public calls;

    function checkpoint(uint256 positionId, uint256 eligibleSeatsBefore) external {
        calls.push(Call({positionId: positionId, eligibleBefore: eligibleSeatsBefore, at: block.timestamp}));
    }

    function count() external view returns (uint256) {
        return calls.length;
    }

    function last() external view returns (Call memory) {
        return calls[calls.length - 1];
    }
}

/// @dev K2-2 (P3-HOUSE-SEAT-CONTRACT sections 5 and 6): the cap in three mutually exclusive counters, the
/// position state machine, whole-seat partial exits, and two custody contracts with no way out but a matured
/// withdrawal or a claim.
contract SeatFlowTest is Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    HousePOTVault internal vault;
    SalePOTReserve internal reserve;
    RecordingHook internal hook;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal sale = address(0x5A1E);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);

    // Draft D-K4 values; the contracts must work for any admissible set.
    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant L = 180 days;
    uint256 internal constant T_EXIT = 30 days;

    uint256 internal aliceHouse;
    uint256 internal bobHouse;
    bytes32 internal saleRole;
    bytes32 internal adminRole;

    function setUp() public {
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats = new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        vault = seats.VAULT();
        reserve = seats.RESERVE();
        hook = new RecordingHook();
        saleRole = seats.SALE_ROLE();
        adminRole = seats.DEFAULT_ADMIN_ROLE();
        vm.startPrank(timelock);
        seats.grantRole(saleRole, sale);
        registry.grantRole(registry.REGISTRAR_ROLE(), sale);
        seats.setSeatPowerHook(hook);
        vm.stopPrank();
        vm.startPrank(sale);
        aliceHouse = registry.register(alice, true);
        bobHouse = registry.register(bob, true);
        vm.stopPrank();
        // The sale's proceeds: the reserve holds the POT it owes before any seat is committed.
        pot.mint(address(reserve), 2_000 * K);
    }

    /// @dev Reverting constructions go through an external helper (forge 1.8 deployCode trap).
    function deployController(
        address timelock_,
        address guardian_,
        HouseRegistry registry_,
        IERC20 token,
        uint256 k,
        uint256 cap,
        uint256 lock,
        uint256 cooldown
    ) external returns (SeatController) {
        return new SeatController(timelock_, guardian_, registry_, token, k, cap, lock, cooldown);
    }

    function _reserveAndCommit(uint256 count) internal {
        vm.startPrank(sale);
        seats.reserveSeats(count);
        seats.commitSeats(count);
        vm.stopPrank();
    }

    function _position(uint256 houseId, uint256 count, uint256 activateAt) internal returns (uint256) {
        // The ledger stores times as uint64; the tests pass block timestamps, which are always in range here.
        vm.prank(sale);
        return seats.createPosition(houseId, count, uint64(activateAt));
    }

    function _checkInvariants() internal view {
        assertLe(seats.everIssued() + seats.committedUnclaimed() + seats.reservedOpen(), N_CAP, "cap");
        assertGe(pot.balanceOf(address(vault)), vault.principalOutstanding(), "vault covers principal");
        assertGe(pot.balanceOf(address(reserve)), reserve.unclaimedSalePOT(), "reserve covers unclaimed");
        uint256 outstanding;
        for (uint256 id = 1; id <= seats.positionCount(); id++) {
            SeatController.Position memory p = seats.positionOf(id);
            assertEq(p.principal, p.unwithdrawnSeats * K, "principal == unwithdrawnSeats * K");
            assertLe(p.exitingSeats, p.unwithdrawnSeats, "cannot exit more than held");
            outstanding += p.principal;
        }
        assertEq(vault.principalOutstanding(), outstanding, "the vault's total equals the positions");
    }

    function test_SC01_ConstructorGuards() public {
        vm.expectRevert(SeatController.ZeroAddress.selector);
        this.deployController(address(0), guardian, registry, IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        vm.expectRevert(SeatController.ZeroAddress.selector);
        this.deployController(timelock, address(0), registry, IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        vm.expectRevert(SeatController.ZeroAddress.selector);
        this.deployController(timelock, guardian, HouseRegistry(address(0)), IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        vm.expectRevert(SeatController.ZeroAddress.selector);
        this.deployController(timelock, guardian, registry, IERC20(address(0)), K, N_CAP, L, T_EXIT);
        vm.expectRevert(SeatController.InvalidConfig.selector);
        this.deployController(timelock, guardian, registry, IERC20(address(pot)), 0, N_CAP, L, T_EXIT);
        vm.expectRevert(SeatController.InvalidConfig.selector);
        this.deployController(timelock, guardian, registry, IERC20(address(pot)), K, 0, L, T_EXIT);
        // A working controller proves the guards are the only reason the others failed, and owns its two vaults.
        SeatController fresh =
            this.deployController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, L, T_EXIT);
        assertEq(fresh.POT_PER_SEAT(), K);
        assertEq(fresh.SEAT_CAP(), N_CAP);
        assertEq(fresh.MIN_LOCK(), L);
        assertEq(fresh.EXIT_COOLDOWN(), T_EXIT);
        assertEq(address(fresh.VAULT().CONTROLLER()), address(fresh));
        assertEq(address(fresh.RESERVE().CONTROLLER()), address(fresh));
        assertTrue(fresh.hasRole(adminRole, timelock));
    }

    function test_SC02_TheCapIsThreeMutuallyExclusiveCounters() public {
        vm.prank(sale);
        seats.reserveSeats(100);
        assertEq(seats.reservedOpen(), 100);
        assertEq(seats.committedUnclaimed(), 0);
        assertEq(seats.everIssued(), 0);
        // Settlement moves seats from the open reservation to what the sale owes; the total never doubles.
        vm.prank(sale);
        seats.commitSeats(40);
        assertEq(seats.reservedOpen(), 60);
        assertEq(seats.committedUnclaimed(), 40);
        assertEq(reserve.unclaimedSalePOT(), 40 * K);
        // Releasing the rest of the reservation lowers only that counter.
        vm.prank(sale);
        seats.releaseReservation(60);
        assertEq(seats.reservedOpen(), 0);
        // A claim turns what is owed into a position.
        _position(aliceHouse, 40, block.timestamp);
        assertEq(seats.committedUnclaimed(), 0);
        assertEq(seats.everIssued(), 40);
        assertEq(reserve.unclaimedSalePOT(), 0);
        assertEq(vault.principalOutstanding(), 40 * K);
        _checkInvariants();
    }

    function test_SC03_TheCapCannotBeExceededByAnyPath() public {
        pot.mint(address(reserve), N_CAP * K);
        vm.startPrank(sale);
        seats.reserveSeats(N_CAP);
        vm.expectRevert(abi.encodeWithSelector(SeatController.SeatCapExceeded.selector, N_CAP + 1, N_CAP));
        seats.reserveSeats(1);
        seats.commitSeats(N_CAP);
        // Everything is now committed: a new reservation would take the total past the cap.
        vm.expectRevert(abi.encodeWithSelector(SeatController.SeatCapExceeded.selector, N_CAP + 1, N_CAP));
        seats.reserveSeats(1);
        vm.stopPrank();
        _position(aliceHouse, N_CAP, block.timestamp);
        assertEq(seats.everIssued(), N_CAP);
        vm.prank(sale);
        vm.expectRevert(abi.encodeWithSelector(SeatController.SeatCapExceeded.selector, N_CAP + 1, N_CAP));
        seats.reserveSeats(1);
        // Closing a position does not free capacity: `everIssued` is "ever".
        uint256 id = 1;
        seats.activate(id);
        vm.warp(block.timestamp + L + 1);
        vm.prank(alice);
        seats.requestExit(id, N_CAP);
        vm.warp(block.timestamp + T_EXIT + 1);
        vm.prank(alice);
        seats.withdraw(id);
        assertEq(seats.everIssued(), N_CAP);
        vm.prank(sale);
        vm.expectRevert(abi.encodeWithSelector(SeatController.SeatCapExceeded.selector, N_CAP + 1, N_CAP));
        seats.reserveSeats(1);
        _checkInvariants();
    }

    function test_SC04_CreateAndActivate() public {
        _reserveAndCommit(10);
        uint256 activateAt = block.timestamp + 7 days;
        uint256 id = _position(aliceHouse, 10, activateAt);
        SeatController.Position memory p = seats.positionOf(id);
        assertEq(uint8(p.state), uint8(SeatController.State.Pending));
        assertEq(p.houseId, aliceHouse);
        assertEq(p.seats, 10);
        assertEq(p.unwithdrawnSeats, 10);
        assertEq(p.principal, 10 * K);
        assertEq(p.activateAt, activateAt);
        assertEq(p.activatedAt, 0);
        assertEq(seats.eligibleSeats(id), 0, "a pending position earns nothing");
        // Not before its time.
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotYetActive.selector, activateAt));
        seats.activate(id);
        vm.warp(activateAt);
        // Activation is permissionless: anyone may start someone else's clock.
        vm.prank(bob);
        seats.activate(id);
        p = seats.positionOf(id);
        assertEq(uint8(p.state), uint8(SeatController.State.Active));
        assertEq(p.activatedAt, activateAt);
        assertEq(p.minLockEnd, activateAt + L);
        assertEq(seats.eligibleSeats(id), 10);
        // Once only.
        vm.expectRevert(abi.encodeWithSelector(SeatController.WrongState.selector, uint8(SeatController.State.Active)));
        seats.activate(id);
        _checkInvariants();
    }

    function test_SC05_CreatePositionGuards() public {
        _reserveAndCommit(10);
        vm.startPrank(sale);
        vm.expectRevert(SeatController.InvalidSeatCount.selector);
        seats.createPosition(aliceHouse, 0, uint64(block.timestamp));
        vm.expectRevert(SeatController.InvalidActivation.selector);
        seats.createPosition(aliceHouse, 1, uint64(0));
        vm.expectRevert(abi.encodeWithSelector(HouseRegistry.UnknownHouse.selector, uint256(99)));
        seats.createPosition(99, 1, uint64(block.timestamp));
        // More than the sale committed.
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotCommitted.selector, uint256(11), uint256(10)));
        seats.createPosition(aliceHouse, 11, uint64(block.timestamp));
        vm.stopPrank();
        // Only the sale role creates positions.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, saleRole)
        );
        vm.prank(alice);
        seats.createPosition(aliceHouse, 1, uint64(block.timestamp));
    }

    function test_SC05b_ZeroSeatsAndUnknownPositionsAreRefusedByName() public {
        // Every counter the cap is made of refuses a zero: a zero would move nothing and still emit as if it had.
        vm.startPrank(sale);
        vm.expectRevert(SeatController.InvalidSeatCount.selector);
        seats.reserveSeats(0);
        vm.expectRevert(SeatController.InvalidSeatCount.selector);
        seats.releaseReservation(0);
        vm.expectRevert(SeatController.InvalidSeatCount.selector);
        seats.commitSeats(0);
        vm.stopPrank();
        // A position that was never created is not a position with zeroes in it: every path to one names it.
        vm.expectRevert(abi.encodeWithSelector(SeatController.UnknownPosition.selector, uint256(99)));
        seats.activate(99);
        vm.expectRevert(abi.encodeWithSelector(SeatController.UnknownPosition.selector, uint256(99)));
        seats.positionOf(99);
    }

    function test_SC06_ExitWaitsForTheLockAndTheCooldown() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        seats.activate(id);
        uint256 minLockEnd = seats.positionOf(id).minLockEnd;
        // Not before the minimum lock.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SeatController.LockNotOver.selector, minLockEnd));
        seats.requestExit(id, 10);
        vm.warp(minLockEnd);
        // Only the House owner.
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotHouseOwner.selector, aliceHouse, bob));
        seats.requestExit(id, 10);
        vm.prank(alice);
        seats.requestExit(id, 4);
        SeatController.Position memory p = seats.positionOf(id);
        assertEq(uint8(p.state), uint8(SeatController.State.Exiting));
        assertEq(p.exitingSeats, 4);
        assertEq(p.exitReadyAt, minLockEnd + T_EXIT);
        assertEq(seats.eligibleSeats(id), 6, "the seats leaving stop earning at once");
        assertEq(p.principal, 10 * K, "principal moves only on withdrawal");
        // One request at a time.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SeatController.ExitPending.selector, minLockEnd + T_EXIT));
        seats.requestExit(id, 1);
        // Not before the cooldown.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SeatController.CooldownNotOver.selector, minLockEnd + T_EXIT));
        seats.withdraw(id);
        vm.warp(minLockEnd + T_EXIT);
        uint256 before = pot.balanceOf(alice);
        // Withdrawal is permissionless in who sends it, but the principal only ever reaches the House owner.
        vm.prank(bob);
        seats.withdraw(id);
        assertEq(pot.balanceOf(alice) - before, 4 * K, "the owner receives exactly the seats withdrawn");
        assertEq(pot.balanceOf(bob), 0);
        p = seats.positionOf(id);
        assertEq(uint8(p.state), uint8(SeatController.State.Withdrawn));
        assertEq(p.unwithdrawnSeats, 6);
        assertEq(p.principal, 6 * K);
        assertEq(p.exitingSeats, 0);
        assertEq(seats.eligibleSeats(id), 6, "the rest keeps earning");
        _checkInvariants();
        // The rest can leave later, without waiting for the lock again.
        vm.prank(alice);
        seats.requestExit(id, 6);
        vm.warp(block.timestamp + T_EXIT);
        vm.prank(alice);
        seats.withdraw(id);
        p = seats.positionOf(id);
        assertEq(uint8(p.state), uint8(SeatController.State.Closed));
        assertEq(p.unwithdrawnSeats, 0);
        assertEq(p.principal, 0);
        assertEq(seats.eligibleSeats(id), 0);
        assertEq(pot.balanceOf(alice), 10 * K);
        assertEq(vault.principalOutstanding(), 0);
        // A closed position does nothing more.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SeatController.WrongState.selector, uint8(SeatController.State.Closed)));
        seats.requestExit(id, 1);
        vm.expectRevert(abi.encodeWithSelector(SeatController.NothingToWithdraw.selector, id));
        seats.withdraw(id);
        _checkInvariants();
    }

    function test_SC07_ExitInputGuards() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        // A pending position cannot exit.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SeatController.WrongState.selector, uint8(SeatController.State.Pending)));
        seats.requestExit(id, 1);
        seats.activate(id);
        vm.warp(block.timestamp + L + 1);
        vm.startPrank(alice);
        vm.expectRevert(SeatController.InvalidSeatCount.selector);
        seats.requestExit(id, 0);
        vm.expectRevert(abi.encodeWithSelector(SeatController.TooManySeats.selector, uint256(11), uint256(10)));
        seats.requestExit(id, 11);
        vm.stopPrank();
        // Nothing to withdraw without a request.
        vm.expectRevert(abi.encodeWithSelector(SeatController.NothingToWithdraw.selector, id));
        seats.withdraw(id);
        vm.expectRevert(abi.encodeWithSelector(SeatController.UnknownPosition.selector, uint256(99)));
        seats.positionOf(99);
    }

    function test_SC08_TheHookIsCalledBeforeEveryChangeInEarningSeats() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        assertEq(hook.count(), 0, "creating a position changes no earning seats");
        seats.activate(id);
        assertEq(hook.count(), 1);
        RecordingHook.Call memory call = hook.last();
        assertEq(call.positionId, id);
        assertEq(call.eligibleBefore, 0, "the hook sees the seats before the change");
        vm.warp(block.timestamp + L + 1);
        vm.prank(alice);
        seats.requestExit(id, 4);
        assertEq(hook.count(), 2);
        call = hook.last();
        assertEq(call.eligibleBefore, 10, "requesting an exit checkpoints the full ten first");
        assertEq(call.at, block.timestamp);
        vm.warp(block.timestamp + T_EXIT);
        vm.prank(alice);
        seats.withdraw(id);
        assertEq(hook.count(), 2, "a withdrawal does not change earning seats, so nothing is checkpointed");
        // The hook is optional and only the admin sets it.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        vm.prank(alice);
        seats.setSeatPowerHook(ISeatPowerHook(address(0)));
        vm.prank(timelock);
        seats.setSeatPowerHook(ISeatPowerHook(address(0)));
        vm.prank(alice);
        seats.requestExit(id, 6);
        assertEq(hook.count(), 2, "with no hook set, nothing is called");
    }

    function test_SC09_GuardianPausesNewSeatsButNeverAnExit() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        seats.activate(id);
        vm.prank(guardian);
        seats.pause();
        vm.startPrank(sale);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        seats.reserveSeats(1);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        seats.commitSeats(1);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        seats.createPosition(aliceHouse, 1, uint64(block.timestamp));
        vm.stopPrank();
        // Everything that returns a House's own money still works while paused.
        vm.warp(block.timestamp + L + 1);
        vm.prank(alice);
        seats.requestExit(id, 10);
        vm.warp(block.timestamp + T_EXIT + 1);
        vm.prank(alice);
        seats.withdraw(id);
        assertEq(pot.balanceOf(alice), 10 * K);
        // The guardian cannot unpause.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, adminRole)
        );
        vm.prank(guardian);
        seats.unpause();
        vm.prank(timelock);
        seats.unpause();
        vm.prank(sale);
        seats.reserveSeats(1);
    }

    function test_SC10_TheVaultsHaveNoOtherWayOut() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        // Only the controller moves anything.
        vm.expectRevert(HousePOTVault.NotController.selector);
        vault.payPrincipal(alice, 1);
        vm.expectRevert(HousePOTVault.NotController.selector);
        vault.creditPrincipal(1);
        vm.expectRevert(SalePOTReserve.NotController.selector);
        reserve.payClaim(alice, 1);
        vm.expectRevert(SalePOTReserve.NotController.selector);
        reserve.commit(1);
        vm.expectRevert(SalePOTReserve.NotController.selector);
        reserve.releaseUnclaimed(alice, 1);
        // Not even the Timelock: there is no sweep, no rescue, no emergency path.
        vm.startPrank(timelock);
        vm.expectRevert(HousePOTVault.NotController.selector);
        vault.payPrincipal(timelock, 1);
        vm.expectRevert(SalePOTReserve.NotController.selector);
        reserve.payClaim(timelock, 1);
        vm.stopPrank();
        // Crediting principal that never arrived is refused, so the cover invariant cannot be broken.
        assertEq(vault.principalOutstanding(), 10 * K);
        assertEq(pot.balanceOf(address(vault)), 10 * K);
        // The unsold remainder can go back to the protocol, but only the part nobody is owed.
        uint256 spare = pot.balanceOf(address(reserve));
        assertEq(reserve.unclaimedSalePOT(), 0);
        vm.startPrank(sale);
        seats.reserveSeats(5);
        seats.commitSeats(5);
        vm.stopPrank();
        assertEq(reserve.unclaimedSalePOT(), 5 * K);
        vm.startPrank(timelock);
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotSpare.selector, spare - 5 * K + 1, spare - 5 * K));
        seats.releaseUnsoldSalePOT(timelock, spare - 5 * K + 1);
        seats.releaseUnsoldSalePOT(timelock, spare - 5 * K);
        vm.stopPrank();
        assertEq(pot.balanceOf(timelock), spare - 5 * K);
        assertEq(pot.balanceOf(address(reserve)), 5 * K);
        _checkInvariants();
        // And the seats that were committed can still be claimed afterwards.
        _position(bobHouse, 5, block.timestamp);
        assertEq(vault.principalOutstanding(), 15 * K);
        _checkInvariants();
        assertEq(id, 1);
    }

    function test_SC11_NoAdminPathChangesTheTermsOfAPosition() public {
        _reserveAndCommit(10);
        uint256 id = _position(aliceHouse, 10, block.timestamp);
        seats.activate(id);
        SeatController.Position memory before = seats.positionOf(id);
        // The contract has no function to raise the cap, change the seat price or shorten a lock: the immutables
        // are the only source of those, and the admin surface is the hook, the pause and the unsold remainder.
        assertEq(seats.SEAT_CAP(), N_CAP);
        assertEq(seats.POT_PER_SEAT(), K);
        vm.prank(guardian);
        seats.pause();
        vm.startPrank(timelock);
        seats.unpause();
        seats.setSeatPowerHook(ISeatPowerHook(address(0)));
        vm.stopPrank();
        SeatController.Position memory unchanged = seats.positionOf(id);
        assertEq(unchanged.seats, before.seats);
        assertEq(unchanged.principal, before.principal);
        assertEq(unchanged.activatedAt, before.activatedAt);
        assertEq(unchanged.minLockEnd, before.minLockEnd);
        assertEq(uint8(unchanged.state), uint8(before.state));
    }

    function test_SC13_OnlyTheAdminReleasesTheUnsoldRemainder() public {
        _reserveAndCommit(5);
        uint256 spare = pot.balanceOf(address(reserve)) - reserve.unclaimedSalePOT();
        // Not the sale, not the guardian, not a House: the remainder is protocol inventory.
        for (uint256 i = 0; i < 3; i++) {
            address caller = i == 0 ? sale : i == 1 ? guardian : alice;
            vm.expectRevert(
                abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, adminRole)
            );
            vm.prank(caller);
            seats.releaseUnsoldSalePOT(caller, spare);
        }
        assertEq(pot.balanceOf(address(reserve)), spare + 5 * K);
        vm.prank(timelock);
        seats.releaseUnsoldSalePOT(timelock, spare);
        assertEq(pot.balanceOf(timelock), spare);
    }

    /// @dev K2-7 finding 01. The invariant campaign shrank to: reserve seats for a sale, release the "spare"
    /// while the sale is still open, then settle — and `settle()` reverts with `NotFunded` for ever, so the
    /// subscribers can neither claim nor be refunded. Seats set aside for a running sale are not spare.
    function test_SC15_TheOpenReservationIsNeverSpare() public {
        uint256 balance = pot.balanceOf(address(reserve));
        vm.prank(sale);
        seats.reserveSeats(100);
        assertEq(reserve.unclaimedSalePOT(), 0, "nothing is committed yet");
        uint256 reservedPrincipal = 100 * K;
        uint256 spare = balance - reservedPrincipal;
        // The whole balance looks spare to the reserve alone; the ledger knows better.
        vm.startPrank(timelock);
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotSpare.selector, spare + 1, spare));
        seats.releaseUnsoldSalePOT(timelock, spare + 1);
        seats.releaseUnsoldSalePOT(timelock, spare);
        vm.stopPrank();
        assertEq(pot.balanceOf(timelock), spare);
        // And what is left is exactly what the settlement needs, so a sale can always be settled.
        vm.prank(sale);
        seats.commitSeats(100);
        assertEq(reserve.unclaimedSalePOT(), reservedPrincipal);
        assertEq(pot.balanceOf(address(reserve)), reservedPrincipal);
        _checkInvariants();
    }

    function test_SC14_NeitherVaultRecordsWhatHasNotArrived() public {
        // Stand-alone copies with this test as their controller, so the guards can be reached directly: through
        // the seat ledger the tokens are always moved first, and then these checks are the last line of defence.
        HousePOTVault bare = new HousePOTVault(IERC20(address(pot)), address(this));
        vm.expectRevert(abi.encodeWithSelector(HousePOTVault.NotFunded.selector, K, uint256(0)));
        bare.creditPrincipal(K);
        pot.mint(address(bare), K - 1);
        vm.expectRevert(abi.encodeWithSelector(HousePOTVault.NotFunded.selector, K, K - 1));
        bare.creditPrincipal(K);
        pot.mint(address(bare), 1);
        bare.creditPrincipal(K);
        assertEq(bare.principalOutstanding(), K);
        // A second credit of the same tokens is refused: the balance covers one, not two.
        vm.expectRevert(abi.encodeWithSelector(HousePOTVault.NotFunded.selector, 2 * K, K));
        bare.creditPrincipal(K);

        SalePOTReserve bareReserve = new SalePOTReserve(IERC20(address(pot)), address(this));
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotFunded.selector, K, uint256(0)));
        bareReserve.commit(K);
        pot.mint(address(bareReserve), K);
        bareReserve.commit(K);
        assertEq(bareReserve.unclaimedSalePOT(), K);
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotFunded.selector, 2 * K, K));
        bareReserve.commit(K);
        // With everything committed there is no spare, so nothing can be released.
        vm.expectRevert(abi.encodeWithSelector(SalePOTReserve.NotSpare.selector, uint256(1), uint256(0)));
        bareReserve.releaseUnclaimed(alice, 1);
    }

    /// @dev K2-7 D1 gap closure: two named refusals the earlier suites never asserted by name.
    function test_SC16_WhatIsNotReservedCannotBeReleasedOrCommitted() public {
        vm.startPrank(sale);
        seats.reserveSeats(10);
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotReserved.selector, uint256(11), uint256(10)));
        seats.releaseReservation(11);
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotReserved.selector, uint256(11), uint256(10)));
        seats.commitSeats(11);
        seats.commitSeats(10);
        // And once they are committed they are no longer reserved, so nothing can be released either.
        vm.expectRevert(abi.encodeWithSelector(SeatController.NotReserved.selector, uint256(1), uint256(0)));
        seats.releaseReservation(1);
        vm.stopPrank();
        assertEq(seats.reservedOpen(), 0);
        assertEq(seats.committedUnclaimed(), 10);
        _checkInvariants();
    }

    function test_SC17_NeitherCustodyContractAcceptsAZeroAddress() public {
        vm.expectRevert(HousePOTVault.ZeroAddress.selector);
        this.deployVault(IERC20(address(0)), address(this));
        vm.expectRevert(HousePOTVault.ZeroAddress.selector);
        this.deployVault(IERC20(address(pot)), address(0));
        vm.expectRevert(SalePOTReserve.ZeroAddress.selector);
        this.deployReserve(IERC20(address(0)), address(this));
        vm.expectRevert(SalePOTReserve.ZeroAddress.selector);
        this.deployReserve(IERC20(address(pot)), address(0));
    }

    /// @dev forge 1.8 deployCode trap: a reverting construction goes through an external helper, or the revert
    /// ends the test early and the test passes without having asserted anything.
    function deployVault(IERC20 token, address controller) external returns (HousePOTVault) {
        return new HousePOTVault(token, controller);
    }

    function deployReserve(IERC20 token, address controller) external returns (SalePOTReserve) {
        return new SalePOTReserve(token, controller);
    }

    function testFuzz_SC12_InvariantsHoldOverRandomSequences(uint256 seed, uint8 steps) public {
        uint256 rounds = uint256(steps) % 24 + 4;
        uint256 state = seed;
        uint256[] memory ids = new uint256[](rounds + 1);
        uint256 idCount;
        pot.mint(address(reserve), 5_000 * K);
        for (uint256 i = 0; i < rounds; i++) {
            state = uint256(keccak256(abi.encode(state, i)));
            uint256 action = state % 6;
            uint256 amount = (state >> 8) % 20 + 1;
            if (action == 0) {
                if (seats.everIssued() + seats.committedUnclaimed() + seats.reservedOpen() + amount <= N_CAP) {
                    vm.prank(sale);
                    seats.reserveSeats(amount);
                }
            } else if (action == 1) {
                uint256 count = seats.reservedOpen() < amount ? seats.reservedOpen() : amount;
                if (count > 0) {
                    vm.prank(sale);
                    seats.commitSeats(count);
                }
            } else if (action == 2) {
                uint256 count = seats.committedUnclaimed() < amount ? seats.committedUnclaimed() : amount;
                if (count > 0) {
                    ids[idCount++] = _position((state >> 16) % 2 == 0 ? aliceHouse : bobHouse, count, block.timestamp);
                }
            } else if (action == 3 && idCount > 0) {
                uint256 id = ids[(state >> 24) % idCount];
                if (seats.positionOf(id).state == SeatController.State.Pending) seats.activate(id);
            } else if (action == 4 && idCount > 0) {
                uint256 id = ids[(state >> 32) % idCount];
                SeatController.Position memory p = seats.positionOf(id);
                bool open = p.state == SeatController.State.Active || p.state == SeatController.State.Withdrawn;
                if (open && p.exitingSeats == 0 && block.timestamp >= p.minLockEnd && p.unwithdrawnSeats > 0) {
                    uint256 count = amount > p.unwithdrawnSeats ? p.unwithdrawnSeats : amount;
                    vm.prank(registry.houseOf(p.houseId).owner);
                    seats.requestExit(id, count);
                }
            } else if (action == 5 && idCount > 0) {
                uint256 id = ids[(state >> 40) % idCount];
                SeatController.Position memory p = seats.positionOf(id);
                if (p.exitingSeats > 0 && block.timestamp >= p.exitReadyAt) seats.withdraw(id);
            }
            vm.warp(block.timestamp + ((state >> 48) % 90) * 1 days);
            _checkInvariants();
        }
        // Whatever the sequence, every POT that left the reserve is either locked or back with its House.
        assertEq(
            pot.balanceOf(address(vault)) + pot.balanceOf(alice) + pot.balanceOf(bob),
            seats.everIssued() * K,
            "no POT is created or lost between the reserve, the vault and the Houses"
        );
    }
}
