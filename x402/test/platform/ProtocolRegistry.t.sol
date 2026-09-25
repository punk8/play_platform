// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ProtocolRegistry} from "../../src/platform/ProtocolRegistry.sol";
import {RevenueReceiver} from "../../src/platform/RevenueReceiver.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract ProtocolRegistryTest is Test {
    address internal timelock = address(0x71E1);
    address internal guardian = address(0x6A2D);
    address internal stranger = address(0x5713);
    address internal collector = address(0xC011);

    RevenueReceiver internal impl;
    ProtocolRegistry internal registry;
    bytes32 internal adminRole;
    bytes32 internal registrarRole;
    bytes32 internal guardianRole;

    event CollectorSet(address indexed collector);
    event ProtocolRegistered(uint256 indexed protocolId, address indexed receiver);
    event ProtocolConfigured(
        uint256 indexed protocolId,
        uint32 indexed configVersion,
        bytes32 agreementHash,
        bytes32 revenueScopeHash,
        uint16 contributionRateBps,
        uint64 termEnd,
        ProtocolRegistry.SettlementPolicy settlementPolicy
    );
    event Forwarded(IERC20 indexed asset, address indexed to, uint256 amount);

    function setUp() public {
        vm.warp(1_800_000_000);
        impl = new RevenueReceiver();
        registry = new ProtocolRegistry(timelock, guardian, address(impl));
        // Cached so that no external call sits between a prank and the call it targets.
        adminRole = registry.DEFAULT_ADMIN_ROLE();
        registrarRole = registry.REGISTRAR_ROLE();
        guardianRole = registry.GUARDIAN_ROLE();
    }

    /// @dev External so a reverting constructor is observed as a call revert, not as the test's own revert.
    function deployRegistry(address timelock_, address guardian_, address impl_) external returns (ProtocolRegistry) {
        return new ProtocolRegistry(timelock_, guardian_, impl_);
    }

    function _register() internal returns (uint256 id, address receiver) {
        vm.prank(timelock);
        (id, receiver) = registry.register(
            keccak256("agreement"),
            keccak256("scope"),
            1500,
            uint64(block.timestamp + 365 days),
            ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
    }

    function _unauthorized(address who, bytes32 role) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, who, role);
    }

    // ============ RG01: registration ============

    function test_RG01_RegisterCreatesReceiverClone() public {
        uint64 termEnd = uint64(block.timestamp + 365 days);
        vm.expectEmit(true, false, false, false);
        emit ProtocolRegistered(1, address(0));
        vm.expectEmit(true, true, false, true);
        emit ProtocolConfigured(
            1,
            1,
            keccak256("agreement"),
            keccak256("scope"),
            1500,
            termEnd,
            ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        (uint256 id, address receiver) = _register();
        assertEq(id, 1, "first protocol");
        assertTrue(receiver != address(0) && receiver != address(impl), "a fresh clone");
        assertEq(registry.protocolIdOf(receiver), 1);
        assertEq(registry.receiverOf(1), receiver);
        assertEq(registry.protocolCount(), 1);
        ProtocolRegistry.Protocol memory p = registry.getProtocol(1);
        assertEq(p.receiver, receiver);
        assertEq(p.agreementHash, keccak256("agreement"));
        assertEq(p.revenueScopeHash, keccak256("scope"));
        assertEq(p.contributionRateBps, 1500);
        assertEq(p.termEnd, termEnd);
        assertEq(uint8(p.settlementPolicy), uint8(ProtocolRegistry.SettlementPolicy.OnChainSplit));
        assertEq(p.configVersion, 1);
        assertEq(RevenueReceiver(receiver).registry(), address(registry), "clone knows its registry");
        assertEq(RevenueReceiver(receiver).protocolId(), 1, "clone knows its protocol id");

        (uint256 id2, address receiver2) = _register();
        assertEq(id2, 2);
        assertTrue(receiver2 != receiver, "each protocol gets its own receiver");
        assertEq(RevenueReceiver(receiver2).protocolId(), 2);
        assertEq(registry.receiverOf(3), address(0), "unknown protocols have no receiver");
    }

    // ============ RG02: validation and roles ============

    function test_RG02_ValidationAndRoles() public {
        vm.expectRevert(ProtocolRegistry.ZeroAddress.selector);
        this.deployRegistry(address(0), guardian, address(impl));
        vm.expectRevert(ProtocolRegistry.ZeroAddress.selector);
        this.deployRegistry(timelock, address(0), address(impl));
        vm.expectRevert(ProtocolRegistry.ZeroAddress.selector);
        this.deployRegistry(timelock, guardian, address(0));

        vm.prank(timelock);
        vm.expectRevert(ProtocolRegistry.InvalidRate.selector);
        registry.register(
            bytes32(0), bytes32(0), 10_001, uint64(block.timestamp + 1), ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        vm.prank(timelock);
        vm.expectRevert(ProtocolRegistry.InvalidTerm.selector);
        registry.register(
            bytes32(0), bytes32(0), 1500, uint64(block.timestamp), ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, registrarRole));
        registry.register(
            bytes32(0), bytes32(0), 1500, uint64(block.timestamp + 1), ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        vm.prank(guardian);
        vm.expectRevert(_unauthorized(guardian, registrarRole));
        registry.register(
            bytes32(0), bytes32(0), 1500, uint64(block.timestamp + 1), ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        assertTrue(registry.hasRole(adminRole, timelock));
        assertTrue(registry.hasRole(registrarRole, timelock));
        assertTrue(registry.hasRole(guardianRole, guardian));
    }

    // ============ RG03: guardian pause covers registrations only ============

    function test_RG03_GuardianPauseOnlyBlocksRegistration() public {
        (uint256 id,) = _register();
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, guardianRole));
        registry.pause();
        vm.prank(guardian);
        registry.pause();
        assertTrue(registry.paused());

        vm.prank(timelock);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.register(
            bytes32(0), bytes32(0), 1500, uint64(block.timestamp + 1), ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
        vm.prank(timelock);
        registry.updateConfig(
            id,
            keccak256("agreement-2"),
            keccak256("scope"),
            1200,
            uint64(block.timestamp + 30 days),
            ProtocolRegistry.SettlementPolicy.PeriodicSettlement
        );
        assertEq(registry.getProtocol(id).configVersion, 2, "config changes are not paused");

        vm.prank(guardian);
        vm.expectRevert(_unauthorized(guardian, adminRole));
        registry.unpause();
        vm.prank(timelock);
        registry.unpause();
        _register();
        assertEq(registry.protocolCount(), 2);
    }

    // ============ RG04: configuration updates ============

    function test_RG04_UpdateConfigBumpsVersion() public {
        (uint256 id,) = _register();
        uint64 termEnd = uint64(block.timestamp + 30 days);
        vm.expectEmit(true, true, false, true);
        emit ProtocolConfigured(
            id,
            2,
            keccak256("agreement-2"),
            keccak256("scope-2"),
            1000,
            termEnd,
            ProtocolRegistry.SettlementPolicy.PeriodicSettlement
        );
        vm.prank(timelock);
        registry.updateConfig(
            id,
            keccak256("agreement-2"),
            keccak256("scope-2"),
            1000,
            termEnd,
            ProtocolRegistry.SettlementPolicy.PeriodicSettlement
        );
        ProtocolRegistry.Protocol memory p = registry.getProtocol(id);
        assertEq(p.configVersion, 2);
        assertEq(p.contributionRateBps, 1000);
        assertEq(p.agreementHash, keccak256("agreement-2"));
        assertEq(registry.receiverOf(id), p.receiver, "the receiver never changes");

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(ProtocolRegistry.UnknownProtocol.selector, 99));
        registry.updateConfig(99, bytes32(0), bytes32(0), 1000, termEnd, ProtocolRegistry.SettlementPolicy.OnChainSplit);
        vm.expectRevert(abi.encodeWithSelector(ProtocolRegistry.UnknownProtocol.selector, 99));
        registry.getProtocol(99);
        vm.prank(timelock);
        vm.expectRevert(ProtocolRegistry.InvalidRate.selector);
        registry.updateConfig(
            id, bytes32(0), bytes32(0), 10_001, termEnd, ProtocolRegistry.SettlementPolicy.OnChainSplit
        );
    }

    // ============ RG05: collector is set once ============

    function test_RG05_CollectorSetOnce() public {
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, adminRole));
        registry.setCollector(collector);
        vm.prank(timelock);
        vm.expectRevert(ProtocolRegistry.ZeroAddress.selector);
        registry.setCollector(address(0));
        vm.expectEmit(true, false, false, true);
        emit CollectorSet(collector);
        vm.prank(timelock);
        registry.setCollector(collector);
        assertEq(registry.collector(), collector);
        vm.prank(timelock);
        vm.expectRevert(ProtocolRegistry.CollectorAlreadySet.selector);
        registry.setCollector(address(0xDEAD));
    }

    // ============ RG06: only the collector moves receiver balances ============

    function test_RG06_ForwardOnlyByCollector() public {
        (, address receiver) = _register();
        MockERC20 asset = new MockERC20("Unit", "U", 6);
        asset.mint(receiver, 1_000_000);

        vm.prank(stranger);
        vm.expectRevert(RevenueReceiver.NotCollector.selector);
        RevenueReceiver(receiver).forward(IERC20(address(asset)), stranger, 1_000_000);
        vm.prank(timelock);
        vm.expectRevert(RevenueReceiver.NotCollector.selector);
        RevenueReceiver(receiver).forward(IERC20(address(asset)), timelock, 1_000_000);

        vm.prank(timelock);
        registry.setCollector(collector);
        vm.expectEmit(true, true, false, true);
        emit Forwarded(IERC20(address(asset)), collector, 400_000);
        vm.prank(collector);
        RevenueReceiver(receiver).forward(IERC20(address(asset)), collector, 400_000);
        assertEq(asset.balanceOf(collector), 400_000);
        assertEq(asset.balanceOf(receiver), 600_000);

        // The implementation itself carries no clone arguments and can never be used as a receiver.
        asset.mint(address(impl), 1);
        vm.prank(collector);
        vm.expectRevert();
        impl.forward(IERC20(address(asset)), collector, 1);
    }
}
