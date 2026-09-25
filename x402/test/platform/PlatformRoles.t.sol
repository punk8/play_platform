// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../src/platform/GenesisSale.sol";
import {HousePOTVault} from "../../src/platform/HousePOTVault.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {SaleEscrow} from "../../src/platform/SaleEscrow.sol";
import {SalePOTReserve} from "../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../src/platform/SeatPowerController.sol";
import {ISeatPowerHook} from "../../src/platform/interfaces/ISeatPowerHook.sol";
import {PlatformTimelock} from "../../src/platform/PlatformTimelock.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @dev K2-7 domain D2 (P3-K2-TEST-DOMAINS-CONTRACT section 2): the role table of the deployed K2 stack, and
/// what each role cannot do. The third check is the one usually missed — a guardian is not a weak admin, and the
/// sale role is not a weak guardian — so every privileged function is called by every *other* role as well.
contract PlatformRolesTest is Test {
    MockERC20 internal pot;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    HousePOTVault internal vault;
    SalePOTReserve internal reserve;
    EpochManager internal epochs;
    GenesisSale internal sale;
    SaleEscrow internal escrow;
    SeatPowerController internal power;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal alice = address(0xA11CE);

    bytes32 internal adminRole;
    bytes32 internal saleRole;
    bytes32 internal guardianRole;
    bytes32 internal registrarRole;

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;

    function setUp() public {
        vm.warp(1_800_000_000);
        pot = new MockERC20("Playpot", "POT", 18);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats = new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, 180 days, 30 days);
        vault = seats.VAULT();
        reserve = seats.RESERVE();
        epochs = new EpochManager(block.timestamp, 30 days, 3);
        sale = new GenesisSale(timelock, registry, seats, epochs);
        escrow = sale.ESCROW();
        power = new SeatPowerController(timelock, seats, epochs);
        adminRole = seats.DEFAULT_ADMIN_ROLE();
        saleRole = seats.SALE_ROLE();
        guardianRole = seats.GUARDIAN_ROLE();
        registrarRole = registry.REGISTRAR_ROLE();
        vm.startPrank(timelock);
        seats.grantRole(saleRole, address(sale));
        registry.grantRole(registrarRole, address(sale));
        seats.setSeatPowerHook(power);
        vm.stopPrank();
        pot.mint(address(reserve), 2_000 * K);
    }

    // ============ the table ============

    /// @dev Whatever address is drawn, if it is not one of the four the deployment names, it holds nothing on
    /// any of the four contracts that have roles.
    function testFuzz_R01_TheRoleTableIsExactlyWhatTheDocumentsSay(address other) public view {
        vm.assume(other != timelock && other != guardian && other != address(sale));
        assertTrue(seats.hasRole(adminRole, timelock), "the Timelock administers the ledger");
        assertTrue(seats.hasRole(guardianRole, guardian), "the guardian can pause it");
        assertTrue(seats.hasRole(saleRole, address(sale)), "the sale is the only seller of seats");
        assertTrue(registry.hasRole(adminRole, timelock) && registry.hasRole(registrarRole, timelock), "registry");
        assertTrue(registry.hasRole(registrarRole, address(sale)), "the sale registers a House on a claim");
        assertTrue(sale.hasRole(adminRole, timelock) && power.hasRole(adminRole, timelock), "sale and seat power");

        // Nobody else, on any contract, in any role — including the deployer of all of them.
        assertFalse(seats.hasRole(adminRole, other) || seats.hasRole(saleRole, other), "ledger");
        assertFalse(seats.hasRole(guardianRole, other) || registry.hasRole(adminRole, other), "ledger or registry");
        assertFalse(registry.hasRole(registrarRole, other) || registry.hasRole(guardianRole, other), "registry");
        assertFalse(sale.hasRole(adminRole, other) || power.hasRole(adminRole, other), "sale or seat power");
        assertFalse(seats.hasRole(adminRole, address(this)), "the deployer kept no admin role");
        assertFalse(seats.hasRole(saleRole, address(seats)), "no contract holds a role on itself");
        // The guardian is not a weak admin, and the sale is not a weak guardian.
        assertFalse(seats.hasRole(adminRole, guardian), "the guardian cannot administer");
        assertFalse(seats.hasRole(guardianRole, address(sale)), "the sale cannot pause");
        assertFalse(registry.hasRole(registrarRole, guardian), "the guardian registers nothing");
    }

    // ============ every privileged function, called by every wrong caller ============

    function testFuzz_R02_TheLedgerRefusesEveryCallerButItsOwn(address stranger) public {
        _assumeStranger(stranger);
        address[4] memory wrong = [stranger, timelock, guardian, address(this)];
        for (uint256 i = 0; i < wrong.length; i++) {
            _denied(wrong[i], saleRole, address(seats), abi.encodeCall(SeatController.reserveSeats, (1)));
            _denied(wrong[i], saleRole, address(seats), abi.encodeCall(SeatController.releaseReservation, (1)));
            _denied(wrong[i], saleRole, address(seats), abi.encodeCall(SeatController.commitSeats, (1)));
            _denied(wrong[i], saleRole, address(seats), abi.encodeCall(SeatController.createPosition, (1, 1, 1)));
        }
        address[4] memory notAdmin = [stranger, guardian, address(sale), address(this)];
        for (uint256 i = 0; i < notAdmin.length; i++) {
            _denied(notAdmin[i], adminRole, address(seats), abi.encodeCall(SeatController.unpause, ()));
            _denied(notAdmin[i], adminRole, address(seats), abi.encodeCall(SeatController.setSeatPowerHook, (power)));
            _denied(
                notAdmin[i],
                adminRole,
                address(seats),
                abi.encodeCall(SeatController.releaseUnsoldSalePOT, (notAdmin[i], 1))
            );
        }
        address[4] memory notGuardian = [stranger, timelock, address(sale), address(this)];
        for (uint256 i = 0; i < notGuardian.length; i++) {
            _denied(notGuardian[i], guardianRole, address(seats), abi.encodeCall(SeatController.pause, ()));
        }
    }

    function testFuzz_R03_TheRegistryAndTheSaleRefuseEveryCallerButTheirOwn(address stranger) public {
        _assumeStranger(stranger);
        address[3] memory notRegistrar = [stranger, guardian, address(this)];
        for (uint256 i = 0; i < notRegistrar.length; i++) {
            _denied(
                notRegistrar[i], registrarRole, address(registry), abi.encodeCall(HouseRegistry.register, (alice, true))
            );
        }
        address[4] memory notAdmin = [stranger, guardian, address(sale), address(this)];
        for (uint256 i = 0; i < notAdmin.length; i++) {
            _denied(
                notAdmin[i],
                adminRole,
                address(registry),
                abi.encodeCall(HouseRegistry.setRightsManifest, (keccak256("v2")))
            );
            _denied(notAdmin[i], adminRole, address(registry), abi.encodeCall(HouseRegistry.unpause, ()));
            _denied(
                notAdmin[i],
                adminRole,
                address(power),
                abi.encodeCall(SeatPowerController.setEligibility, (keccak256("root"), keccak256("rules")))
            );
        }
        address[3] memory notGuardian = [stranger, timelock, address(this)];
        for (uint256 i = 0; i < notGuardian.length; i++) {
            _denied(notGuardian[i], guardianRole, address(registry), abi.encodeCall(HouseRegistry.pause, ()));
        }
    }

    // ============ what no role can do ============

    /// @dev The list the trust model stands on. Each of these is attempted by the Timelock — the most privileged
    /// address in the system — and by the guardian, and must fail for both.
    function test_R04_NoRoleCanTouchCustodyOrASubscribersETH() public {
        _aPosition();
        address[2] memory most = [timelock, guardian];
        for (uint256 i = 0; i < most.length; i++) {
            address who = most[i];
            vm.startPrank(who);
            vm.expectRevert(HousePOTVault.NotController.selector);
            vault.payPrincipal(who, 1);
            vm.expectRevert(HousePOTVault.NotController.selector);
            vault.creditPrincipal(1);
            vm.expectRevert(SalePOTReserve.NotController.selector);
            reserve.payClaim(who, 1);
            vm.expectRevert(SalePOTReserve.NotController.selector);
            reserve.releaseUnclaimed(who, 1);
            vm.expectRevert(SaleEscrow.NotSale.selector);
            escrow.payUse(who, 1);
            vm.expectRevert(SaleEscrow.NotSale.selector);
            escrow.payRefund(who, 1);
            vm.expectRevert(SaleEscrow.NotSale.selector);
            escrow.accept();
            vm.stopPrank();
        }
        // Nor can anyone push ETH in by the back door and call it a subscription.
        vm.deal(timelock, 1 ether);
        vm.prank(timelock);
        (bool ok,) = address(escrow).call{value: 1 ether}("");
        assertFalse(ok, "a plain transfer into the escrow is refused");
        assertEq(address(escrow).balance, 0, "so the escrow holds nothing it cannot account for");
    }

    function test_R05_NoRoleCanMoveACharterOrRewriteAHousesTerms() public {
        vm.prank(timelock);
        uint256 houseId = registry.register(alice, true);
        bytes32 issued = charter.rightsManifestHashOf(houseId);
        address[3] memory who = [timelock, guardian, alice];
        for (uint256 i = 0; i < who.length; i++) {
            vm.startPrank(who[i]);
            vm.expectRevert(FounderCharter.TransferDisabled.selector);
            charter.transferFrom(alice, who[i], houseId);
            vm.expectRevert(FounderCharter.TransferDisabled.selector);
            charter.approve(who[i], houseId);
            vm.expectRevert(FounderCharter.TransferDisabled.selector);
            charter.setApprovalForAll(who[i], true);
            vm.expectRevert(FounderCharter.NotRegistry.selector);
            charter.issue(who[i], houseId + 100, keccak256("mine"), true);
            vm.stopPrank();
        }
        // A new manifest binds later Houses only.
        vm.prank(timelock);
        registry.setRightsManifest(keccak256("v2"));
        assertEq(charter.rightsManifestHashOf(houseId), issued, "an issued Charter is never rewritten");
        assertEq(registry.houseOf(houseId).rightsManifestHash, issued, "nor is the House's own record");
        // And the Charter's registry is set once, by the deployer, before any House exists: no role can name
        // another one, and the deployer cannot name a second.
        vm.prank(timelock);
        vm.expectRevert(FounderCharter.NotDeployer.selector);
        charter.setRegistry(timelock);
        vm.expectRevert(FounderCharter.RegistryAlreadySet.selector);
        charter.setRegistry(timelock);
    }

    function test_R06_NoRoleCanChangeFrozenTermsOrAddSeatPower() public {
        _freeze();
        GenesisSale.Terms memory frozen = sale.terms();
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GenesisSale.WrongState.selector, uint8(GenesisSale.State.Frozen)));
        this.freezeAgain();
        assertEq(sale.terms().termsHash, frozen.termsHash, "the terms are what they were");
        assertEq(sale.terms().priceWeiPerSeat, frozen.priceWeiPerSeat, "and so is the price");

        // Seat power has one writer — the ledger's hook — and no administrative entry at all.
        address[3] memory who = [timelock, guardian, alice];
        for (uint256 i = 0; i < who.length; i++) {
            vm.prank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(SeatPowerController.NotTheSeatLedger.selector, who[i]));
            power.checkpoint(1, 1_000_000);
        }
        // Recording an eligibility version changes no figure a distribution is measured in.
        vm.prank(timelock);
        power.setEligibility(keccak256("root"), keccak256("rules"));
        assertEq(power.epochPower(epochs.epochAt(block.timestamp)), 0, "setting a version adds no seat power");
        assertEq(power.eligibilityVersion(), 1, "only the version moved");
    }

    /// @dev The Timelock the deployment plan builds: the multisig proposes and cancels, anyone executes, and from
    /// the first block the Timelock is its own only admin — so even the multisig changes its roles or its delay
    /// only through a proposed operation that waits the delay out.
    function test_R07_TheTimelockAdministersItselfAndOnlyThroughItsOwnDelay() public {
        address safe = address(0x5AFE);
        address[] memory proposers = new address[](1);
        proposers[0] = safe;
        address[] memory executors = new address[](1);
        executors[0] = address(0);
        PlatformTimelock lock = new PlatformTimelock(2 days, proposers, executors, address(0));
        bytes32 admin = lock.DEFAULT_ADMIN_ROLE();
        bytes32 proposer = lock.PROPOSER_ROLE();
        assertEq(lock.getMinDelay(), 2 days);
        assertTrue(
            lock.hasRole(proposer, safe) && lock.hasRole(lock.CANCELLER_ROLE(), safe),
            "the multisig proposes and cancels"
        );
        assertTrue(lock.hasRole(lock.EXECUTOR_ROLE(), address(0)), "anyone executes a ready operation");
        assertTrue(lock.hasRole(admin, address(lock)), "the Timelock administers itself");
        assertFalse(lock.hasRole(admin, safe) || lock.hasRole(admin, address(this)), "and nobody else does");

        // Not directly: the multisig is no admin, and the delay answers only to the Timelock itself.
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, safe, admin));
        lock.grantRole(proposer, alice);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockUnauthorizedCaller.selector, safe));
        lock.updateDelay(0);

        // Through itself: proposed, not executable a second early, then executed by a stranger.
        bytes memory call = abi.encodeCall(TimelockController.updateDelay, (3 days));
        vm.prank(safe);
        lock.schedule(address(lock), 0, call, bytes32(0), bytes32(0), 2 days);
        bytes32 id = lock.hashOperation(address(lock), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 2 days - 1);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                TimelockController.TimelockUnexpectedOperationState.selector,
                id,
                bytes32(1 << uint8(TimelockController.OperationState.Ready))
            )
        );
        lock.execute(address(lock), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        lock.execute(address(lock), 0, call, bytes32(0), bytes32(0));
        assertEq(lock.getMinDelay(), 3 days, "changed, and only by waiting the old delay out");
    }

    /// @dev Reverting calls with arguments the compiler must keep on the stack go through an external helper
    /// (the forge 1.8 `deployCode` / `expectRevert` trap: a revert inside the frame would end the test early).
    function freezeAgain() external {
        vm.prank(timelock);
        _freezeWith(keccak256("k2-7-roles-second"));
    }

    // ============ helpers ============

    function _assumeStranger(address stranger) internal view {
        vm.assume(stranger != timelock && stranger != guardian && stranger != address(sale));
        vm.assume(stranger != address(this) && stranger != address(0));
    }

    /// @dev The refusal is read off the call itself, not left to `vm.expectRevert`. A pending `expectRevert`
    /// does **not** fail the test when a low-level call succeeds — checked here with a mutation: dropping
    /// `onlyRole` from `pause()` left the earlier version of this helper entirely green.
    function _denied(address caller, bytes32 role, address target, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory returned) = target.call(data);
        assertFalse(ok, "the call was allowed when it should have been refused");
        assertEq(
            returned,
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role),
            "refused, but not with the role error naming this caller and this role"
        );
    }

    function _aPosition() internal {
        vm.prank(timelock);
        uint256 houseId = registry.register(alice, true);
        vm.startPrank(address(sale));
        seats.reserveSeats(10);
        seats.commitSeats(10);
        seats.createPosition(houseId, 10, uint64(block.timestamp + 1));
        vm.stopPrank();
    }

    function _freeze() internal {
        vm.prank(timelock);
        _freezeWith(keccak256("k2-7-roles"));
    }

    function _freezeWith(bytes32 hash) internal {
        GenesisSale.Terms memory terms;
        terms.priceWeiPerSeat = 0.1 ether;
        terms.seatsForSale = 1_200;
        terms.softCapSeats = 300;
        terms.saleStart = uint64(block.timestamp + 1 days);
        terms.saleEnd = uint64(block.timestamp + 4 days);
        terms.settleBy = uint64(block.timestamp + 5 days);
        terms.activationTime = uint64(block.timestamp + 5 days);
        terms.eligibilityRoot = keccak256("list");
        terms.termsHash = hash;
        for (uint256 i = 0; i < 4; i++) {
            terms.uses[i] = GenesisSale.Use({to: address(uint160(0x1000 + i)), bps: 2_500});
        }
        sale.freezeTerms(terms);
    }
}
