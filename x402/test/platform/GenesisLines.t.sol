// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {GenesisLineEscrow} from "../../src/platform/GenesisLineEscrow.sol";
import {GenesisVestingWallet} from "../../src/platform/GenesisVestingWallet.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

/// @dev K1-1 deployment parameters: the decided genesis table (plan A) must be deliverable at TGE, before the
/// stage-2 vaults exist. Escrows hold the sale principal and the pool POT until the Timelock forwards them once;
/// vesting wallets hold the team and ecosystem lines behind their cliffs.
contract GenesisLinesTest is Test {
    uint256 constant T0 = 1_800_000_000;
    uint256 constant EPOCH = 30 days;
    uint256 constant POT = 1e18;
    uint256 constant GENESIS = 8_000_000 * POT;
    uint256 constant MAX = 10_000_000 * POT;

    address internal timelock = address(0x71E1);
    address internal guardian = address(0x6A2D);
    address internal teamSafe = address(0x7EA5);
    address internal ecosystemSafe = address(0xEC05);
    address internal stranger = address(0x5713);
    address internal salePotReserve = address(0x5A1E);
    address internal marketVault = address(0x4A5C);
    address internal rewardReserve = address(0x4E5E);
    address internal treasuryVault = address(0x7E5A);

    MockERC20 internal pot;
    GenesisLineEscrow internal escrow;
    GenesisVestingWallet internal vesting;

    event Forwarded(bytes32 indexed line, address indexed token, address indexed to, uint256 amount);

    function setUp() public {
        pot = new MockERC20("Playpot", "POT", 18);
        escrow = new GenesisLineEscrow(timelock, "sale-principal");
        vesting = new GenesisVestingWallet("team", teamSafe, uint64(T0 + 6 * EPOCH), uint64(24 * EPOCH));
        vm.warp(T0);
    }

    function deployEscrow(address admin, bytes32 line) external returns (GenesisLineEscrow) {
        return new GenesisLineEscrow(admin, line);
    }

    // ============ GE01: the escrow forwards its whole balance once, on the admin's word only ============

    function test_GE01_EscrowForwardsOnceInFull() public {
        assertEq(escrow.ADMIN(), timelock);
        assertEq(escrow.LINE(), bytes32("sale-principal"));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GenesisLineEscrow.NothingToForward.selector, address(pot)));
        escrow.forward(IERC20(address(pot)), salePotReserve);

        pot.mint(address(escrow), 1_500_000 * POT);
        vm.prank(stranger);
        vm.expectRevert(GenesisLineEscrow.NotAdmin.selector);
        escrow.forward(IERC20(address(pot)), salePotReserve);
        vm.prank(timelock);
        vm.expectRevert(GenesisLineEscrow.ZeroAddress.selector);
        escrow.forward(IERC20(address(pot)), address(0));

        vm.expectEmit(true, true, true, true);
        emit Forwarded(bytes32("sale-principal"), address(pot), salePotReserve, 1_500_000 * POT);
        vm.prank(timelock);
        uint256 moved = escrow.forward(IERC20(address(pot)), salePotReserve);
        assertEq(moved, 1_500_000 * POT);
        assertEq(pot.balanceOf(salePotReserve), 1_500_000 * POT);
        assertEq(pot.balanceOf(address(escrow)), 0);
        assertEq(escrow.forwardedTo(address(pot)), salePotReserve);

        // A second forward is refused even after more tokens arrive: the line moved once, to one place.
        pot.mint(address(escrow), 1 * POT);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GenesisLineEscrow.AlreadyForwarded.selector, address(pot)));
        escrow.forward(IERC20(address(pot)), marketVault);
        // Another token is an independent one-shot.
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        other.mint(address(escrow), 5 * POT);
        vm.prank(timelock);
        escrow.forward(IERC20(address(other)), marketVault);
        assertEq(other.balanceOf(marketVault), 5 * POT);

        vm.expectRevert(GenesisLineEscrow.ZeroAddress.selector);
        this.deployEscrow(address(0), "x");
        vm.expectRevert(GenesisLineEscrow.InvalidLine.selector);
        this.deployEscrow(timelock, bytes32(0));
    }

    // ============ GE02: the vesting wallet releases nothing before the cliff, then linearly ============

    function test_GE02_VestingWalletCliffThenLinear() public {
        assertEq(vesting.LINE(), bytes32("team"));
        assertEq(vesting.owner(), teamSafe);
        assertEq(vesting.start(), T0 + 6 * EPOCH);
        assertEq(vesting.duration(), 24 * EPOCH);
        pot.mint(address(vesting), 1_500_000 * POT);
        assertEq(vesting.vestedAmount(address(pot), uint64(T0 + 6 * EPOCH - 1)), 0, "nothing before the cliff");
        assertEq(vesting.vestedAmount(address(pot), uint64(T0 + 6 * EPOCH)), 0, "nothing at the cliff itself");
        assertEq(
            vesting.vestedAmount(address(pot), uint64(T0 + 18 * EPOCH)), 750_000 * POT, "half way through the 24 epochs"
        );
        assertEq(vesting.vestedAmount(address(pot), uint64(T0 + 30 * EPOCH)), 1_500_000 * POT, "fully vested");
        vm.warp(T0 + 18 * EPOCH);
        assertEq(vesting.releasable(address(pot)), 750_000 * POT);
        vm.prank(stranger);
        vesting.release(address(pot));
        assertEq(pot.balanceOf(teamSafe), 750_000 * POT, "anyone may release, only the beneficiary is paid");
        assertEq(vesting.released(address(pot)), 750_000 * POT);
        vm.warp(T0 + 30 * EPOCH);
        vesting.release(address(pot));
        assertEq(pot.balanceOf(teamSafe), 1_500_000 * POT);
    }

    // ============ GE03: the decided table (plan A) is minted, distributed and forwarded end to end ============

    function test_GE03_PlanATableDistributesAndForwards() public {
        GenesisLineEscrow saleEscrow = new GenesisLineEscrow(timelock, "sale-principal");
        GenesisLineEscrow polEscrow = new GenesisLineEscrow(timelock, "initial-pol");
        GenesisVestingWallet team =
            new GenesisVestingWallet("team", teamSafe, uint64(T0 + 6 * EPOCH), uint64(24 * EPOCH));
        GenesisVestingWallet ecosystem =
            new GenesisVestingWallet("ecosystem", ecosystemSafe, uint64(T0 + 3 * EPOCH), uint64(24 * EPOCH));
        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](6);
        table[0] = GenesisAllocator.Line({to: address(saleEscrow), amount: 1_500_000 * POT});
        table[1] = GenesisAllocator.Line({to: address(polEscrow), amount: 500_000 * POT});
        table[2] = GenesisAllocator.Line({to: rewardReserve, amount: 2_500_000 * POT});
        table[3] = GenesisAllocator.Line({to: address(team), amount: 1_500_000 * POT});
        table[4] = GenesisAllocator.Line({to: address(ecosystem), amount: 1_000_000 * POT});
        table[5] = GenesisAllocator.Line({to: treasuryVault, amount: 1_000_000 * POT});
        bytes32 tableHash = keccak256(abi.encode(table));
        POTToken token = new POTToken("Playpot", "POT", GENESIS, MAX, timelock, table, tableHash);
        GenesisAllocator allocator = GenesisAllocator(token.GENESIS_ALLOCATOR());
        assertEq(allocator.TABLE_HASH(), tableHash);
        assertEq(keccak256(abi.encode(allocator.lines())), tableHash, "the table anyone can read is the hashed one");
        assertEq(allocator.TOTAL(), GENESIS);
        assertEq(token.totalSupply(), GENESIS);
        assertEq(token.completeSupply(), GENESIS);
        assertEq(token.maxSupplyEffective(), MAX);

        vm.prank(stranger);
        allocator.distribute();
        assertEq(token.balanceOf(address(saleEscrow)), 1_500_000 * POT);
        assertEq(token.balanceOf(address(polEscrow)), 500_000 * POT);
        assertEq(token.balanceOf(rewardReserve), 2_500_000 * POT);
        assertEq(token.balanceOf(address(team)), 1_500_000 * POT);
        assertEq(token.balanceOf(address(ecosystem)), 1_000_000 * POT);
        assertEq(token.balanceOf(treasuryVault), 1_000_000 * POT);
        assertEq(token.balanceOf(address(allocator)), 0, "every atom left the allocator");

        // Stage 2 arrives: the Timelock forwards the two escrowed lines to the vaults that now exist.
        vm.prank(timelock);
        saleEscrow.forward(IERC20(address(token)), salePotReserve);
        vm.prank(timelock);
        polEscrow.forward(IERC20(address(token)), marketVault);
        assertEq(token.balanceOf(salePotReserve), 1_500_000 * POT);
        assertEq(token.balanceOf(marketVault), 500_000 * POT);
        // The ecosystem cliff is shorter than the team cliff.
        assertEq(ecosystem.vestedAmount(address(token), uint64(T0 + 3 * EPOCH + 12 * EPOCH)), 500_000 * POT);
        assertEq(team.vestedAmount(address(token), uint64(T0 + 3 * EPOCH + 12 * EPOCH)), 562_500 * POT);
        // Nobody can mint: the controller is unset and the admin is not a minter.
        vm.prank(timelock);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        token.mint(timelock, 1);
    }
}
