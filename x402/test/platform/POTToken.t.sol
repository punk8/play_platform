// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract POTTokenTest is Test {
    uint256 constant GENESIS = 1_000e18;
    uint256 constant MAX = 1_500e18;
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    address internal timelock = address(0x71E1);
    address internal controller = address(0xC0A7);
    address internal stranger = address(0x5713);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA401);

    POTToken internal token;
    GenesisAllocator internal allocator;
    GenesisAllocator.Line[] internal table;
    bytes32 internal tableHash;

    event IssuanceControllerSet(address indexed controller);
    event SupplyCommitted(uint256 amount, uint256 committedNotMinted);
    event SupplyUncommitted(uint256 amount, uint256 committedNotMinted);
    event MaxSupplyReduced(uint256 burned, uint256 maxSupplyEffective);
    event GenesisAllocated(uint256 indexed index, address indexed to, uint256 amount);
    event GenesisDistributed(bytes32 indexed tableHash, uint256 total);

    function setUp() public {
        table.push(GenesisAllocator.Line({to: alice, amount: 600e18}));
        table.push(GenesisAllocator.Line({to: bob, amount: 300e18}));
        table.push(GenesisAllocator.Line({to: carol, amount: 100e18}));
        tableHash = keccak256(abi.encode(table));
        token = new POTToken("Playpot Token", "POT", GENESIS, MAX, timelock, table, tableHash);
        allocator = GenesisAllocator(token.GENESIS_ALLOCATOR());
    }

    /// @dev External so a reverting constructor is observed as a call revert, not as the test's own revert.
    function deployToken(uint256 genesis, uint256 max, address admin) external returns (POTToken) {
        return new POTToken("Playpot Token", "POT", genesis, max, admin, table, tableHash);
    }

    function deployAllocator(address asset, GenesisAllocator.Line[] memory lines, bytes32 hash, uint256 genesis)
        external
        returns (GenesisAllocator)
    {
        return new GenesisAllocator(IERC20(asset), lines, hash, genesis);
    }

    function _setController() internal {
        vm.prank(timelock);
        token.setIssuanceController(controller);
    }

    // ============ PT01: genesis ============

    function test_PT01_GenesisMintedOnceToTheAllocator() public {
        assertEq(token.name(), "Playpot Token");
        assertEq(token.symbol(), "POT");
        assertEq(token.totalSupply(), GENESIS);
        assertEq(token.balanceOf(address(allocator)), GENESIS, "the whole genesis sits in the allocator");
        assertEq(token.maxSupplyEffective(), MAX);
        assertEq(token.completeSupply(), GENESIS);
        assertEq(token.committedNotMinted(), 0);
        assertEq(token.ADMIN(), timelock);
        assertEq(token.GENESIS_SUPPLY(), GENESIS);
        assertEq(token.issuanceController(), address(0), "no minter until the admin sets one");
        assertEq(address(allocator.TOKEN()), address(token));
        assertEq(allocator.TABLE_HASH(), tableHash);
        assertEq(allocator.TOTAL(), GENESIS);

        vm.expectRevert(POTToken.InvalidGenesis.selector);
        this.deployToken(0, MAX, timelock);
        vm.expectRevert(POTToken.InvalidGenesis.selector);
        this.deployToken(MAX + 1, MAX, timelock);
        vm.expectRevert(POTToken.ZeroAddress.selector);
        this.deployToken(GENESIS, MAX, address(0));
    }

    // ============ PT02: the mint gate ============

    function test_PT02_MintOnlyByTheControllerSetOnce() public {
        vm.prank(timelock);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        token.mint(alice, 1);
        vm.prank(stranger);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        token.mint(alice, 1);
        vm.prank(stranger);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        token.commit(1);

        vm.prank(stranger);
        vm.expectRevert(POTToken.NotAdmin.selector);
        token.setIssuanceController(controller);
        vm.prank(timelock);
        vm.expectRevert(POTToken.ZeroAddress.selector);
        token.setIssuanceController(address(0));
        vm.expectEmit(true, false, false, true);
        emit IssuanceControllerSet(controller);
        _setController();
        assertEq(token.issuanceController(), controller);
        vm.prank(timelock);
        vm.expectRevert(POTToken.IssuanceControllerAlreadySet.selector);
        token.setIssuanceController(stranger);

        vm.prank(controller);
        token.mint(alice, 1e18);
        assertEq(token.totalSupply(), GENESIS + 1e18);
        assertEq(token.balanceOf(alice), 1e18);
        vm.prank(timelock);
        vm.expectRevert(POTToken.NotIssuanceController.selector);
        token.mint(alice, 1);
    }

    // ============ PT03: the effective cap ============

    function test_PT03_CapCoversMintedAndCommittedSupply() public {
        _setController();
        uint256 headroom = MAX - GENESIS; // 500e18
        vm.expectEmit(false, false, false, true);
        emit SupplyCommitted(headroom, headroom);
        vm.prank(controller);
        token.commit(headroom);
        assertEq(token.completeSupply(), MAX, "commitments count toward the complete supply");
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, 1, 0));
        token.commit(1);
        // A mint consumes commitments first, so the cap check sees the whole request against the headroom.
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, headroom + 1, headroom));
        token.mint(alice, headroom + 1);
        assertEq(token.committedNotMinted(), headroom, "a failed mint leaves the commitment untouched");

        // Minting against a commitment does not count twice.
        vm.prank(controller);
        token.mint(alice, 200e18);
        assertEq(token.committedNotMinted(), headroom - 200e18);
        assertEq(token.completeSupply(), MAX, "still fully committed");
        vm.expectEmit(false, false, false, true);
        emit SupplyUncommitted(300e18, 0);
        vm.prank(controller);
        token.uncommit(300e18);
        assertEq(token.completeSupply(), GENESIS + 200e18);
        vm.prank(controller);
        vm.expectRevert(POTToken.CommitmentUnderflow.selector);
        token.uncommit(1);

        vm.prank(controller);
        token.mint(bob, 300e18);
        assertEq(token.totalSupply(), MAX, "exactly at the cap");
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, 1, 0));
        token.mint(bob, 1);
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, 1, 0));
        token.commit(1);
    }

    // ============ PT04: burning lowers the cap for good ============

    function test_PT04_BurnLowersTheCapPermanently() public {
        allocator.distribute();
        vm.expectEmit(false, false, false, true);
        emit MaxSupplyReduced(100e18, MAX - 100e18);
        vm.prank(alice);
        token.burn(100e18);
        assertEq(token.totalSupply(), GENESIS - 100e18);
        assertEq(token.maxSupplyEffective(), MAX - 100e18, "the burned amount leaves the cap");

        vm.prank(alice);
        token.approve(bob, 50e18);
        vm.prank(bob);
        token.burnFrom(alice, 50e18);
        assertEq(token.maxSupplyEffective(), MAX - 150e18);
        assertEq(token.totalSupply(), GENESIS - 150e18);

        _setController();
        uint256 headroom = token.maxSupplyEffective() - token.totalSupply();
        assertEq(headroom, MAX - GENESIS, "burning changes neither the headroom nor what was burned");
        vm.prank(controller);
        token.mint(carol, headroom);
        assertEq(token.totalSupply(), MAX - 150e18, "the final reachable supply is lower by exactly the burns");
        vm.prank(controller);
        vm.expectRevert(abi.encodeWithSelector(POTToken.SupplyCapExceeded.selector, 1, 0));
        token.mint(carol, 1);
    }

    // ============ PT05: complete supply ============

    function test_PT05_CompleteSupplyTracksEveryPath() public {
        _setController();
        allocator.distribute();
        vm.prank(controller);
        token.commit(100e18);
        assertEq(token.completeSupply(), GENESIS + 100e18);
        vm.prank(controller);
        token.mint(bob, 40e18);
        assertEq(token.completeSupply(), GENESIS + 100e18, "minting a commitment moves it, not the total");
        vm.prank(controller);
        token.uncommit(60e18);
        assertEq(token.completeSupply(), GENESIS + 40e18);
        vm.prank(alice);
        token.burn(10e18);
        assertEq(token.completeSupply(), GENESIS + 30e18);
        assertEq(token.completeSupply(), token.totalSupply() + token.committedNotMinted());
    }

    // ============ PT06: permit ============

    function test_PT06_PermitGrantsAllowance() public {
        uint256 ownerKey = 0xA11CE;
        address owner = vm.addr(ownerKey);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, bob, 25e18, token.nonces(owner), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        token.permit(owner, bob, 25e18, deadline, v, r, s);
        assertEq(token.allowance(owner, bob), 25e18);
        assertEq(token.nonces(owner), 1);
    }

    // ============ PT07: supply discipline under random sequences ============

    function testFuzz_PT07_SupplyDiscipline(uint256 seed, uint8 stepsRaw) public {
        _setController();
        allocator.distribute();
        uint256 steps = bound(uint256(stepsRaw), 1, 30);
        uint256 previousMax = token.maxSupplyEffective();
        for (uint256 i = 0; i < steps; i++) {
            bytes32 h = keccak256(abi.encode(seed, i));
            uint256 op = uint256(h) % 4;
            uint256 amount = 1 + ((uint256(h) >> 8) % 400e18);
            if (op == 0) {
                vm.prank(controller);
                try token.commit(amount) {} catch {}
            } else if (op == 1) {
                vm.prank(controller);
                try token.mint(carol, amount) {} catch {}
            } else if (op == 2) {
                vm.prank(controller);
                try token.uncommit(amount) {} catch {}
            } else {
                uint256 burnable = token.balanceOf(alice);
                if (burnable > 0) {
                    vm.prank(alice);
                    token.burn(amount % burnable + 1 > burnable ? burnable : amount % burnable + 1);
                }
            }
            assertLe(token.totalSupply() + token.committedNotMinted(), token.maxSupplyEffective(), "cap");
            assertLe(token.maxSupplyEffective(), previousMax, "the cap never rises");
            assertEq(token.completeSupply(), token.totalSupply() + token.committedNotMinted());
            previousMax = token.maxSupplyEffective();
        }
    }

    // ============ GA01: table checks ============

    function test_GA01_TableIsValidated() public {
        MockERC20 asset = new MockERC20("Mock", "MCK", 18);
        GenesisAllocator.Line[] memory lines = new GenesisAllocator.Line[](2);
        lines[0] = GenesisAllocator.Line({to: alice, amount: 1e18});
        lines[1] = GenesisAllocator.Line({to: bob, amount: 2e18});
        bytes32 hash = keccak256(abi.encode(lines));

        vm.expectRevert(abi.encodeWithSelector(GenesisAllocator.AllocationSumMismatch.selector, 3e18, 4e18));
        this.deployAllocator(address(asset), lines, hash, 4e18);
        vm.expectRevert(GenesisAllocator.TableHashMismatch.selector);
        this.deployAllocator(address(asset), lines, keccak256("other"), 3e18);
        vm.expectRevert(GenesisAllocator.ZeroAddress.selector);
        this.deployAllocator(address(0), lines, hash, 3e18);

        GenesisAllocator.Line[] memory zeroTo = new GenesisAllocator.Line[](1);
        zeroTo[0] = GenesisAllocator.Line({to: address(0), amount: 1e18});
        vm.expectRevert(abi.encodeWithSelector(GenesisAllocator.InvalidLine.selector, 0));
        this.deployAllocator(address(asset), zeroTo, keccak256(abi.encode(zeroTo)), 1e18);
        GenesisAllocator.Line[] memory zeroAmount = new GenesisAllocator.Line[](2);
        zeroAmount[0] = GenesisAllocator.Line({to: alice, amount: 1e18});
        zeroAmount[1] = GenesisAllocator.Line({to: bob, amount: 0});
        vm.expectRevert(abi.encodeWithSelector(GenesisAllocator.InvalidLine.selector, 1));
        this.deployAllocator(address(asset), zeroAmount, keccak256(abi.encode(zeroAmount)), 1e18);
        GenesisAllocator.Line[] memory empty = new GenesisAllocator.Line[](0);
        vm.expectRevert(GenesisAllocator.EmptyTable.selector);
        this.deployAllocator(address(asset), empty, keccak256(abi.encode(empty)), 0);

        GenesisAllocator ok = this.deployAllocator(address(asset), lines, hash, 3e18);
        assertEq(ok.lineCount(), 2);
        assertEq(ok.lineAt(1).to, bob);
        assertEq(ok.lineAt(1).amount, 2e18);
    }

    // ============ GA02 / GA03: one distribution, anyone may trigger it ============

    function test_GA02_GA03_DistributeOnceByAnyone() public {
        assertFalse(allocator.distributed());
        assertEq(allocator.lineCount(), 3);
        vm.expectEmit(true, true, false, true);
        emit GenesisAllocated(0, alice, 600e18);
        vm.expectEmit(true, true, false, true);
        emit GenesisAllocated(1, bob, 300e18);
        vm.expectEmit(true, true, false, true);
        emit GenesisAllocated(2, carol, 100e18);
        vm.expectEmit(true, false, false, true);
        emit GenesisDistributed(tableHash, GENESIS);
        vm.prank(stranger);
        allocator.distribute();
        assertTrue(allocator.distributed());
        assertEq(token.balanceOf(alice), 600e18);
        assertEq(token.balanceOf(bob), 300e18);
        assertEq(token.balanceOf(carol), 100e18);
        assertEq(token.balanceOf(address(allocator)), 0, "nothing stays behind");
        assertEq(token.totalSupply(), GENESIS, "distribution mints nothing");
        vm.expectRevert(GenesisAllocator.AlreadyDistributed.selector);
        allocator.distribute();
    }

    // ============ GA04: a standalone allocator needs its funding first ============

    function test_GA04_StandaloneAllocatorRequiresFunding() public {
        MockERC20 asset = new MockERC20("Mock", "MCK", 18);
        GenesisAllocator.Line[] memory lines = new GenesisAllocator.Line[](1);
        lines[0] = GenesisAllocator.Line({to: alice, amount: 5e18});
        GenesisAllocator standalone =
            new GenesisAllocator(IERC20(address(asset)), lines, keccak256(abi.encode(lines)), 5e18);
        vm.expectRevert(GenesisAllocator.GenesisNotFunded.selector);
        standalone.distribute();
        asset.mint(address(standalone), 4e18);
        vm.expectRevert(GenesisAllocator.GenesisNotFunded.selector);
        standalone.distribute();
        asset.mint(address(standalone), 1e18);
        standalone.distribute();
        assertEq(asset.balanceOf(alice), 5e18);
    }
}
