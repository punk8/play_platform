// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {TreasuryVault} from "../../src/platform/TreasuryVault.sol";
import {CapitalAllocationController} from "../../src/platform/CapitalAllocationController.sol";
import {ICapitalAllocationController} from "../../src/platform/interfaces/ICapitalAllocationController.sol";
import {IPOTSupply} from "../../src/platform/interfaces/IPOTSupply.sol";
import {IEpochManager} from "../../src/platform/interfaces/IEpochManager.sol";
import {ITreasuryVault} from "../../src/platform/interfaces/ITreasuryVault.sol";
import {MockPOTSupply} from "./mocks/MockPOTSupply.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";

contract CapitalAllocationControllerTest is Test {
    uint256 constant T0 = 1_800_000_000;
    uint256 constant LEN = 30 days;
    uint256 constant CAP_BPS = 200;
    uint256 constant SUPPLY = 10_000_000e18;
    uint256 constant APP = 100e18;
    uint256 constant STAKE = 50e18;
    uint256 constant LAUNCH = 30e18;
    uint256 constant INVENTORY = 200e18;

    address internal timelock = address(0x71E1);
    address internal allocator = address(0xA110);
    address internal stranger = address(0x5713);
    address internal alice = address(0xA11CE);

    EpochManager internal epochs;
    TreasuryVault internal vault;
    MockPOTSupply internal pot;
    CapitalAllocationController internal cac;
    MockERC20 internal u;
    bytes32 internal budgetRole;
    bytes32 internal allocatorRole;
    bytes32 internal vaultAllocatorRole;

    event InventoryTotalSet(uint256 total, uint64 version);
    event BucketBudgetSet(ICapitalAllocationController.Bucket indexed bucket, uint256 amount, uint64 version);
    event MonthCheckpointed(uint64 indexed monthId, uint256 completeSupply);
    event CapitalCommitted(
        uint256 indexed id,
        ICapitalAllocationController.Bucket indexed bucket,
        uint256 indexed protocolId,
        uint64 epochId,
        uint64 monthId,
        uint256 amount,
        uint64 version
    );
    event ReservationReleased(uint256 indexed id, uint64 version);
    event ReservationConfirmed(uint256 indexed id, uint64 version);
    event BackedBudgetSet(IERC20 indexed asset, uint256 amount, uint64 version);
    event CashCommitted(
        IERC20 indexed asset, bytes32 indexed useId, address indexed to, uint256 amount, uint64 version
    );

    function setUp() public {
        epochs = new EpochManager(T0, LEN, 3);
        vault = new TreasuryVault(timelock);
        pot = new MockPOTSupply(SUPPLY);
        u = new MockERC20("Unit", "U", 6);
        cac = new CapitalAllocationController(timelock, pot, epochs, vault, CAP_BPS);
        budgetRole = cac.BUDGET_ROLE();
        allocatorRole = cac.ALLOCATOR_ROLE();
        vaultAllocatorRole = vault.ALLOCATOR_ROLE();
        vm.startPrank(timelock);
        vault.grantRole(vaultAllocatorRole, address(cac));
        cac.grantRole(allocatorRole, allocator);
        cac.setInventoryTotal(INVENTORY);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, APP);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.Stake, STAKE);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.Launch, LAUNCH);
        vm.stopPrank();
        vm.warp(T0);
    }

    /// @dev External so a reverting constructor is observed as a call revert, not as the test's own revert.
    function deployController(address timelock_, address pot_, address epochs_, address vault_, uint256 bps)
        external
        returns (CapitalAllocationController)
    {
        return new CapitalAllocationController(
            timelock_, IPOTSupply(pot_), IEpochManager(epochs_), ITreasuryVault(vault_), bps
        );
    }

    function _unauthorized(address who, bytes32 role) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, who, role);
    }

    function _reserve(ICapitalAllocationController.Bucket bucket, uint256 amount) internal returns (uint256 id) {
        uint64 v = cac.ledgerVersion();
        uint64 epoch = epochs.currentEpoch(); // read before the prank so no call sits between it and reserve
        vm.prank(allocator);
        id = cac.reserve(bucket, 1, amount, epoch, v);
    }

    // ============ CA01: budgets and inventory ============

    function test_CA01_BudgetsRespectInventoryAndCommitments() public {
        vm.prank(timelock);
        vm.expectRevert(CapitalAllocationController.InventoryExceeded.selector);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, APP + 21e18);
        vm.prank(timelock);
        vm.expectRevert(CapitalAllocationController.InventoryExceeded.selector);
        cac.setInventoryTotal(INVENTORY - 21e18);
        vm.prank(timelock);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, APP + 20e18);
        assertEq(cac.bucketBudget(uint256(ICapitalAllocationController.Bucket.App)), APP + 20e18);
        vm.prank(timelock);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, APP);

        _reserve(ICapitalAllocationController.Bucket.App, 40e18);
        vm.prank(timelock);
        vm.expectRevert(CapitalAllocationController.BudgetBelowCommitted.selector);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, 39e18);
        vm.prank(timelock);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, 40e18);
        assertEq(cac.bucketBudget(uint256(ICapitalAllocationController.Bucket.App)), 40e18);

        vm.expectRevert(CapitalAllocationController.ZeroAddress.selector);
        this.deployController(address(0), address(pot), address(epochs), address(vault), CAP_BPS);
        vm.expectRevert(CapitalAllocationController.ZeroAddress.selector);
        this.deployController(timelock, address(0), address(epochs), address(vault), CAP_BPS);
        vm.expectRevert(CapitalAllocationController.ZeroAddress.selector);
        this.deployController(timelock, address(pot), address(0), address(vault), CAP_BPS);
        vm.expectRevert(CapitalAllocationController.ZeroAddress.selector);
        this.deployController(timelock, address(pot), address(epochs), address(0), CAP_BPS);
        vm.expectRevert(CapitalAllocationController.InvalidConfig.selector);
        this.deployController(timelock, address(pot), address(epochs), address(vault), 10_001);
        assertEq(cac.MONTHLY_CAP_BPS(), CAP_BPS);
    }

    // ============ CA02: bucket isolation ============

    function test_CA02_BucketsAreIsolated() public {
        _reserve(ICapitalAllocationController.Bucket.App, APP);
        uint64 v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(
            abi.encodeWithSelector(
                CapitalAllocationController.BucketBudgetExceeded.selector, ICapitalAllocationController.Bucket.App
            )
        );
        cac.reserve(ICapitalAllocationController.Bucket.App, 1, 1, 1, v);
        _reserve(ICapitalAllocationController.Bucket.Stake, STAKE);
        _reserve(ICapitalAllocationController.Bucket.Launch, LAUNCH);
        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(
            abi.encodeWithSelector(
                CapitalAllocationController.BucketBudgetExceeded.selector, ICapitalAllocationController.Bucket.Launch
            )
        );
        cac.reserve(ICapitalAllocationController.Bucket.Launch, 1, 1, 1, v);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.App)), APP);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.Stake)), STAKE);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.Launch)), LAUNCH);
        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(CapitalAllocationController.InvalidAmount.selector);
        cac.reserve(ICapitalAllocationController.Bucket.App, 1, 0, 1, v);
    }

    // ============ CA03: monthly cap ============

    function test_CA03_MonthlyCapFromCompleteSupply() public {
        pot.set(1_000e18); // cap 2% = 20e18 for the month snapshotted at first use
        _reserve(ICapitalAllocationController.Bucket.App, 20e18);
        assertEq(cac.monthlyCap(1), 20e18);
        assertEq(cac.monthlyRewardCommitted(1), 20e18);
        uint64 v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.MonthlyCapExceeded.selector, uint64(1)));
        cac.reserve(ICapitalAllocationController.Bucket.Stake, 1, 1, 1, v);

        vm.warp(epochs.epochEnd(1));
        pot.set(2_000e18);
        _reserve(ICapitalAllocationController.Bucket.App, 30e18);
        assertEq(cac.monthlyCap(2), 40e18, "a new month, a new snapshot");
        assertEq(cac.monthlyRewardCommitted(2), 30e18);
        assertEq(cac.monthlyRewardCommitted(1), 20e18, "the old month is untouched");

        vm.warp(T0 - 1);
        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(CapitalAllocationController.BeforeEpochGenesis.selector);
        cac.reserve(ICapitalAllocationController.Bucket.App, 1, 1e18, 0, v);
    }

    // ============ CA04: the snapshot is fixed once per month ============

    function test_CA04_SnapshotFixedAtFirstUse() public {
        uint256 id = _reserve(ICapitalAllocationController.Bucket.App, 5e18);
        assertEq(cac.monthStartCompleteSupply(1), SUPPLY);
        pot.set(1e18);
        assertEq(cac.monthlyCap(1), (SUPPLY * CAP_BPS) / 10_000, "later supply changes do not move this month's cap");
        vm.expectRevert(CapitalAllocationController.AlreadyCheckpointed.selector);
        cac.checkpointEpoch(1);
        vm.expectRevert(CapitalAllocationController.NotCurrentEpoch.selector);
        cac.checkpointEpoch(2);
        vm.expectRevert(CapitalAllocationController.NotCurrentEpoch.selector);
        cac.checkpointEpoch(0);

        vm.warp(epochs.epochStart(2));
        vm.expectEmit(true, false, false, true);
        emit MonthCheckpointed(2, 1e18);
        vm.prank(stranger);
        cac.checkpointEpoch(2);
        assertEq(cac.monthlyCap(2), (1e18 * CAP_BPS) / 10_000);
        ICapitalAllocationController.Reservation memory r = cac.reservationOf(id);
        assertEq(r.monthId, 1);
        assertEq(r.epochId, 1);
    }

    // ============ CA05: ledger version ============

    function test_CA05_LedgerVersionGuardsEveryMutation() public {
        uint64 v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.VersionMismatch.selector, uint64(v + 1), v));
        cac.reserve(ICapitalAllocationController.Bucket.App, 1, 1e18, 1, v + 1);

        vm.prank(timelock);
        cac.setInventoryTotal(INVENTORY);
        assertEq(cac.ledgerVersion(), v + 1, "inventory bumps the version");
        vm.prank(timelock);
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, APP);
        assertEq(cac.ledgerVersion(), v + 2, "budget bumps the version");
        uint256 id = _reserve(ICapitalAllocationController.Bucket.App, 1e18);
        assertEq(cac.ledgerVersion(), v + 3, "reserve bumps the version");
        vm.prank(allocator);
        cac.confirm(id, v + 3);
        assertEq(cac.ledgerVersion(), v + 4, "confirm bumps the version");
        uint256 id2 = _reserve(ICapitalAllocationController.Bucket.App, 1e18);
        vm.prank(allocator);
        cac.release(id2, v + 5);
        assertEq(cac.ledgerVersion(), v + 6, "release bumps the version");
        vm.prank(timelock);
        cac.setBackedAvailableBudget(IERC20(address(u)), 1e6);
        assertEq(cac.ledgerVersion(), v + 7, "cash budget bumps the version");
        u.mint(address(vault), 1e6);
        vm.prank(allocator);
        cac.commitCash(IERC20(address(u)), keccak256("use"), alice, 1e6, v + 7);
        assertEq(cac.ledgerVersion(), v + 8, "cash commitment bumps the version");
        vm.prank(allocator);
        vm.expectRevert(
            abi.encodeWithSelector(CapitalAllocationController.VersionMismatch.selector, uint64(v + 7), uint64(v + 8))
        );
        cac.release(id, v + 7);
    }

    function test_CA05b_EveryWriteChecksTheVersionAndNamesWhatItCannotFind() public {
        uint256 id = _reserve(ICapitalAllocationController.Bucket.App, 1e18);
        uint64 v = cac.ledgerVersion();
        vm.startPrank(allocator);
        // A stale version refuses each write on its own, not only the ones a caller happens to try first.
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.VersionMismatch.selector, uint64(v - 1), v));
        cac.confirm(id, v - 1);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.VersionMismatch.selector, uint64(v + 1), v));
        cac.commitCash(IERC20(address(u)), keccak256("use"), alice, 1, v + 1);
        // A reservation that was never made cannot be confirmed into existence.
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.UnknownReservation.selector, uint256(99)));
        cac.confirm(99, v);
        vm.stopPrank();
        // Cash committed to nobody would leave the treasury for good: refused before the vault is asked. The vault
        // refuses the zero address too, with an error of the same name, so the test names which contract refused.
        vm.prank(timelock);
        cac.setBackedAvailableBudget(IERC20(address(u)), 1e6);
        u.mint(address(vault), 1e6);
        uint64 w = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(CapitalAllocationController.ZeroAddress.selector, address(cac));
        cac.commitCash(IERC20(address(u)), keccak256("use"), address(0), 1e6, w);
        assertEq(u.balanceOf(address(vault)), 1e6, "nothing left the vault");
    }

    // ============ CA06: release ============

    function test_CA06_ReleaseReturnsBothCounters() public {
        uint256 id = _reserve(ICapitalAllocationController.Bucket.App, 10e18);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.App)), 10e18);
        assertEq(cac.monthlyRewardCommitted(1), 10e18);
        uint64 v = cac.ledgerVersion();
        vm.expectEmit(true, false, false, true);
        emit ReservationReleased(id, v + 1);
        vm.prank(allocator);
        cac.release(id, v);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.App)), 0, "bucket freed");
        assertEq(cac.monthlyRewardCommitted(1), 0, "monthly counter freed");
        assertEq(uint8(cac.reservationOf(id).status), uint8(ICapitalAllocationController.ReservationStatus.Released));

        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.NotReleasable.selector, id));
        cac.release(id, v);
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.NotConfirmable.selector, id));
        cac.confirm(id, v);
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.UnknownReservation.selector, 99));
        cac.release(99, v);
    }

    // ============ CA07: confirm ============

    function test_CA07_ConfirmedReservationsStayCounted() public {
        uint256 id = _reserve(ICapitalAllocationController.Bucket.Stake, 7e18);
        uint64 v = cac.ledgerVersion();
        vm.expectEmit(true, false, false, true);
        emit ReservationConfirmed(id, v + 1);
        vm.prank(allocator);
        cac.confirm(id, v);
        assertEq(uint8(cac.reservationOf(id).status), uint8(ICapitalAllocationController.ReservationStatus.Confirmed));
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.Stake)), 7e18, "still counted");
        assertEq(cac.monthlyRewardCommitted(1), 7e18, "claims never refund the cap");
        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.NotReleasable.selector, id));
        cac.release(id, v);
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.NotConfirmable.selector, id));
        cac.confirm(id, v);
    }

    // ============ CA08: cash budget and vault outflow ============

    function test_CA08_CashCommitmentsAreBackedAndPaidByTheVault() public {
        u.mint(address(vault), 100e6);
        uint64 v = cac.ledgerVersion();
        vm.expectEmit(true, false, false, true);
        emit BackedBudgetSet(IERC20(address(u)), 60e6, v + 1);
        vm.prank(timelock);
        cac.setBackedAvailableBudget(IERC20(address(u)), 60e6);

        v = cac.ledgerVersion();
        vm.expectEmit(true, true, true, true);
        emit CashCommitted(IERC20(address(u)), keccak256("grant-1"), alice, 40e6, v + 1);
        vm.prank(allocator);
        cac.commitCash(IERC20(address(u)), keccak256("grant-1"), alice, 40e6, v);
        assertEq(u.balanceOf(alice), 40e6, "paid out of the vault");
        assertEq(vault.balanceOf(IERC20(address(u))), 60e6);
        assertEq(cac.committedCash(IERC20(address(u))), 40e6);

        v = cac.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(CapitalAllocationController.CashBudgetExceeded.selector);
        cac.commitCash(IERC20(address(u)), keccak256("grant-2"), alice, 21e6, v);
        vm.prank(allocator);
        vm.expectRevert(CapitalAllocationController.InvalidAmount.selector);
        cac.commitCash(IERC20(address(u)), keccak256("grant-2"), alice, 0, v);
        vm.prank(timelock);
        vm.expectRevert(CapitalAllocationController.BudgetBelowCommitted.selector);
        cac.setBackedAvailableBudget(IERC20(address(u)), 39e6);

        // The vault role sits on the controller, never on the operator.
        vm.prank(allocator);
        vm.expectRevert(_unauthorized(allocator, vaultAllocatorRole));
        vault.withdraw(IERC20(address(u)), allocator, 1);
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, allocatorRole));
        cac.commitCash(IERC20(address(u)), keccak256("grant-3"), stranger, 1, v);
    }

    // ============ CA09: role matrix ============

    function test_CA09_RoleMatrix() public {
        vm.prank(allocator);
        vm.expectRevert(_unauthorized(allocator, budgetRole));
        cac.setInventoryTotal(1);
        vm.prank(allocator);
        vm.expectRevert(_unauthorized(allocator, budgetRole));
        cac.setBucketBudget(ICapitalAllocationController.Bucket.App, 1);
        vm.prank(allocator);
        vm.expectRevert(_unauthorized(allocator, budgetRole));
        cac.setBackedAvailableBudget(IERC20(address(u)), 1);
        uint64 v = cac.ledgerVersion();
        vm.prank(timelock);
        vm.expectRevert(_unauthorized(timelock, allocatorRole));
        cac.reserve(ICapitalAllocationController.Bucket.App, 1, 1e18, 1, v);
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, allocatorRole));
        cac.confirm(1, v);
        vm.prank(stranger);
        cac.checkpointEpoch(1);
        assertEq(cac.monthStartCompleteSupply(1), SUPPLY, "checkpoints are permissionless");
        assertTrue(cac.hasRole(cac.DEFAULT_ADMIN_ROLE(), timelock));
        assertTrue(cac.hasRole(budgetRole, timelock));
    }

    // ============ CA11: the real token's complete supply drives the cap ============

    function test_CA11_MonthlyCapUsesTheTokenCompleteSupply() public {
        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line({to: alice, amount: 1_000e18});
        POTToken realToken =
            new POTToken("Playpot Token", "POT", 1_000e18, 1_500e18, timelock, table, keccak256(abi.encode(table)));
        address issuer = address(0x1551);
        vm.prank(timelock);
        realToken.setIssuanceController(issuer);
        CapitalAllocationController real = new CapitalAllocationController(timelock, realToken, epochs, vault, CAP_BPS);
        vm.startPrank(timelock);
        real.grantRole(allocatorRole, allocator);
        real.setInventoryTotal(INVENTORY);
        real.setBucketBudget(ICapitalAllocationController.Bucket.App, APP);
        vm.stopPrank();

        vm.prank(stranger);
        real.checkpointEpoch(1);
        assertEq(real.monthlyCap(1), (1_000e18 * CAP_BPS) / 10_000, "2% of the genesis supply");
        vm.prank(issuer);
        realToken.commit(100e18);
        assertEq(real.monthlyCap(1), (1_000e18 * CAP_BPS) / 10_000, "this month's snapshot does not move");
        vm.warp(epochs.epochStart(2));
        vm.prank(stranger);
        real.checkpointEpoch(2);
        assertEq(real.monthlyCap(2), (1_100e18 * CAP_BPS) / 10_000, "commitments count in the complete supply");
        uint64 v = real.ledgerVersion();
        vm.prank(allocator);
        real.reserve(ICapitalAllocationController.Bucket.App, 1, 22e18, 2, v);
        v = real.ledgerVersion();
        vm.prank(allocator);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.MonthlyCapExceeded.selector, uint64(2)));
        real.reserve(ICapitalAllocationController.Bucket.App, 1, 1, 2, v);
    }

    // ============ CA10: ledger bounds under random sequences ============

    uint256[] internal live;

    function testFuzz_CA10_LedgerBounds(uint256 seed, uint8 stepsRaw) public {
        uint256 steps = bound(uint256(stepsRaw), 1, 30);
        for (uint256 i = 0; i < steps; i++) {
            bytes32 h = keccak256(abi.encode(seed, i));
            uint256 op = uint256(h) % 5;
            uint64 v = cac.ledgerVersion();
            if (op == 0 || op == 1) {
                ICapitalAllocationController.Bucket b = ICapitalAllocationController.Bucket((uint256(h) >> 8) % 3);
                uint256 amount = 1e18 + ((uint256(h) >> 16) % 60e18);
                vm.prank(allocator);
                try cac.reserve(b, 1, amount, 1, v) returns (uint256 id) {
                    live.push(id);
                } catch {}
            } else if (op == 2 && live.length > 0) {
                uint256 id = live[(uint256(h) >> 8) % live.length];
                vm.prank(allocator);
                try cac.release(id, v) {} catch {}
            } else if (op == 3 && live.length > 0) {
                uint256 id = live[(uint256(h) >> 8) % live.length];
                vm.prank(allocator);
                try cac.confirm(id, v) {} catch {}
            } else if (op == 4) {
                ICapitalAllocationController.Bucket b = ICapitalAllocationController.Bucket((uint256(h) >> 8) % 3);
                uint256 amount = (uint256(h) >> 16) % 120e18;
                vm.prank(timelock);
                try cac.setBucketBudget(b, amount) {} catch {}
            }
            _assertBounds();
        }
    }

    function _assertBounds() internal view {
        uint256 sum;
        for (uint256 b = 0; b < 3; b++) {
            assertLe(cac.bucketCommitted(b), cac.bucketBudget(b), "committed within the bucket budget");
            sum += cac.bucketBudget(b);
        }
        assertLe(sum, cac.inventoryTotal(), "bucket budgets within the inventory");
        assertLe(cac.monthlyRewardCommitted(1), cac.monthlyCap(1), "monthly commitments within the cap");
        assertLe(cac.committedCash(IERC20(address(u))), cac.backedAvailableBudget(IERC20(address(u))));
    }

    function test_CA12_POTBoughtForPartnersSharesTheMonthlyCapAndTouchesNoBucket() public {
        address buyer = address(0xB0B);
        bytes32 purchaseRole = cac.PURCHASE_ROLE();
        vm.prank(timelock);
        cac.grantRole(purchaseRole, buyer);
        pot.set(1_000e18); // a monthly cap of 20e18, snapshotted at first use

        // Only its own role may count a purchase; the allocator's does not reach it.
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, purchaseRole));
        cac.commitPurchasedPot(1);
        vm.prank(allocator);
        vm.expectRevert(_unauthorized(allocator, purchaseRole));
        cac.commitPurchasedPot(1);
        vm.prank(buyer);
        vm.expectRevert(CapitalAllocationController.InvalidAmount.selector);
        cac.commitPurchasedPot(0);

        // A reservation and a purchase draw on one monthly cap (V0.4 p21), and the purchase moves no bucket.
        uint256 id = _reserve(ICapitalAllocationController.Bucket.App, 12e18);
        uint64 v = cac.ledgerVersion();
        vm.expectEmit(address(cac));
        emit CapitalAllocationController.PurchasedPotCommitted(1, 8e18, v + 1);
        vm.prank(buyer);
        cac.commitPurchasedPot(8e18);
        assertEq(cac.ledgerVersion(), v + 1, "a commitment is a mutation like any other");
        assertEq(cac.monthlyRewardCommitted(1), 20e18);
        assertEq(cac.purchasedPotCommitted(), 8e18);
        assertEq(cac.bucketCommitted(uint256(ICapitalAllocationController.Bucket.App)), 12e18, "only the reservation's bucket moved");
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(CapitalAllocationController.MonthlyCapExceeded.selector, uint64(1)));
        cac.commitPurchasedPot(1);

        // A released reservation frees room for either kind; a purchase is final and is never released.
        v = cac.ledgerVersion();
        vm.prank(allocator);
        cac.release(id, v);
        vm.prank(buyer);
        cac.commitPurchasedPot(12e18);
        assertEq(cac.monthlyRewardCommitted(1), 20e18);
        assertEq(cac.purchasedPotCommitted(), 20e18);

        // The next month is checkpointed by whichever use comes first; before the calendar there is no month.
        vm.warp(epochs.epochEnd(1));
        vm.prank(buyer);
        cac.commitPurchasedPot(1e18);
        assertTrue(cac.monthCheckpointed(2));
        assertEq(cac.monthlyRewardCommitted(2), 1e18);
        vm.warp(T0 - 1);
        vm.prank(buyer);
        vm.expectRevert(CapitalAllocationController.BeforeEpochGenesis.selector);
        cac.commitPurchasedPot(1);
    }
}
