// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockPositionManager} from "./mocks/MockPositionManager.sol";
import {MockV3Pool} from "./mocks/MockV3.sol";
import {MarketLiquidityVault} from "../../src/platform/MarketLiquidityVault.sol";
import {POLManager} from "../../src/platform/POLManager.sol";
import {IPositionManager} from "../../src/platform/interfaces/IPositionManager.sol";

/// @dev K2-4 (P3-POL-CONTRACT): custody of the protocol's own liquidity, one frozen set of pool parameters, and
/// four operations that all return their result to the vault — the recipient is never a parameter.
contract POLFlowTest is Test {
    MockPositionManager internal venue;
    MockERC20 internal pot;
    MockERC20 internal weth;
    MarketLiquidityVault internal vault;
    POLManager internal manager;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal alice = address(0xA11CE);

    /// @dev An arbitrary Q64.96 price; the mock venue does not price, it only records.
    uint160 internal constant PRICE = uint160(1 << 96);
    uint256 internal constant POOL_POT = 500_000 ether;
    uint256 internal constant POOL_WETH = 150 ether;
    bytes32 internal adminRole;
    bytes32 internal guardianRole;
    address internal token0;
    address internal token1;
    uint256 internal amount0;
    uint256 internal amount1;

    function setUp() public {
        vm.warp(1_800_000_000);
        venue = new MockPositionManager();
        MockERC20 a = new MockERC20("Playpot", "POT", 18);
        MockERC20 b = new MockERC20("Wrapped Ether", "WETH", 18);
        // The venue orders the pair; the vault is built the same way, whichever address came out lower.
        (pot, weth) = (a, b);
        (token0, token1) = address(a) < address(b) ? (address(a), address(b)) : (address(b), address(a));
        (amount0, amount1) = token0 == address(a) ? (POOL_POT, POOL_WETH) : (POOL_WETH, POOL_POT);
        vault = new MarketLiquidityVault(_venue(), IERC20(token0), IERC20(token1));
        manager = new POLManager(timelock, guardian, vault);
        vault.setManager(address(manager));
        adminRole = manager.DEFAULT_ADMIN_ROLE();
        guardianRole = manager.GUARDIAN_ROLE();
        // The genesis line put the pool POT here; the sale's settlement put the WETH here.
        MockERC20(token0).mint(address(vault), amount0);
        MockERC20(token1).mint(address(vault), amount1);
    }

    function _terms() internal view returns (POLManager.PoolTerms memory) {
        return POLManager.PoolTerms({
            token0: token0,
            token1: token1,
            fee: 3000,
            tickLower: -60000,
            tickUpper: 60000,
            amount0: amount0,
            amount1: amount1,
            amount0Min: amount0 * 9_500 / 10_000,
            amount1Min: amount1 * 9_500 / 10_000,
            sqrtPriceX96: PRICE,
            sqrtPriceMinX96: PRICE - PRICE / 20,
            sqrtPriceMaxX96: PRICE + PRICE / 20,
            observationCardinalityNext: 720,
            termsHash: keccak256("initial-pool-parameters-v1")
        });
    }

    function _freezeAndOpen() internal returns (uint256 tokenId) {
        vm.startPrank(timelock);
        manager.freezePoolTerms(_terms());
        tokenId = manager.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _checkNothingStranded() internal view {
        assertEq(IERC20(token0).balanceOf(address(manager)), 0, "the manager holds no pool asset");
        assertEq(IERC20(token1).balanceOf(address(manager)), 0, "the manager holds no pool asset");
        assertEq(venue.balanceOf(address(manager)), 0, "the manager holds no position");
        assertEq(IERC20(token0).allowance(address(manager), address(venue)), 0, "no approval is left standing");
        assertEq(IERC20(token1).allowance(address(manager), address(venue)), 0, "no approval is left standing");
    }

    /// @dev The mock matches the venue's interface by signature, not by inheritance (its ERC721 base has a
    /// non-virtual `safeTransferFrom`), so it is passed by address where the interface is expected.
    function _venue() internal view returns (IPositionManager) {
        return IPositionManager(address(venue));
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deployVault(IPositionManager pm, IERC20 t0, IERC20 t1) external returns (MarketLiquidityVault) {
        return new MarketLiquidityVault(pm, t0, t1);
    }

    function deployManager(address timelock_, address guardian_, MarketLiquidityVault vault_)
        external
        returns (POLManager)
    {
        return new POLManager(timelock_, guardian_, vault_);
    }

    function test_PL01_ConstructorGuardsAndWiring() public {
        vm.expectRevert(MarketLiquidityVault.ZeroAddress.selector);
        this.deployVault(IPositionManager(address(0)), IERC20(token0), IERC20(token1));
        vm.expectRevert(MarketLiquidityVault.ZeroAddress.selector);
        this.deployVault(_venue(), IERC20(address(0)), IERC20(token1));
        // The venue orders the pair by address; a vault built the other way round is refused at birth, where the
        // mistake can still be fixed, rather than at the first mint.
        vm.expectRevert(abi.encodeWithSelector(MarketLiquidityVault.PairOutOfOrder.selector, token1, token0));
        this.deployVault(_venue(), IERC20(token1), IERC20(token0));
        MarketLiquidityVault fresh = this.deployVault(_venue(), IERC20(token0), IERC20(token1));
        vm.expectRevert(POLManager.ZeroAddress.selector);
        this.deployManager(address(0), guardian, fresh);
        vm.expectRevert(POLManager.ZeroAddress.selector);
        this.deployManager(timelock, guardian, MarketLiquidityVault(address(0)));
        POLManager freshManager = this.deployManager(timelock, guardian, fresh);
        assertEq(address(freshManager.POSITION_MANAGER()), address(venue), "the manager reads the venue from the vault");
        // The manager is named once, and naming it lets it operate the vault's positions at the venue.
        vm.expectRevert(MarketLiquidityVault.NotManager.selector);
        vm.prank(alice);
        fresh.sendToManager(IERC20(token0), 1);
        // Only the deployer names it: naming a manager approves it for every position, so nobody else may race to it.
        assertEq(fresh.DEPLOYER(), address(this));
        vm.prank(alice);
        vm.expectRevert(MarketLiquidityVault.NotDeployer.selector);
        fresh.setManager(alice);
        fresh.setManager(address(freshManager));
        assertTrue(venue.isApprovedForAll(address(fresh), address(freshManager)));
        vm.expectRevert(MarketLiquidityVault.ManagerAlreadySet.selector);
        fresh.setManager(alice);
        MarketLiquidityVault third = this.deployVault(_venue(), IERC20(token0), IERC20(token1));
        vm.expectRevert(MarketLiquidityVault.ZeroAddress.selector);
        third.setManager(address(0));
    }

    function test_PL02_PoolTermsAreFrozenOnceAndValidated() public {
        POLManager.PoolTerms memory t = _terms();
        vm.startPrank(timelock);
        t.token0 = alice;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        (t.token0, t.token1) = (t.token1, t.token0);
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.tickLower = t.tickUpper;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.amount0 = 0;
        t.amount1 = 0;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.amount0Min = t.amount0 + 1;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.termsHash = bytes32(0);
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        // What the venue would refuse at the open is refused at the freeze, while it can still be fixed.
        t = _terms();
        t.fee = 2500; // a tier the factory has not enabled
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.tickLower = -59_970; // off the 3000 tier's spacing of 60
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        (t.tickLower, t.tickUpper) = (-887_280, 887_280); // on the spacing, outside the venue's range
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        // The band must contain the initial price and cannot start at zero.
        t = _terms();
        t.sqrtPriceMinX96 = 0;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.sqrtPriceMinX96 = PRICE + 1;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        t = _terms();
        t.sqrtPriceMaxX96 = PRICE - 1;
        vm.expectRevert(POLManager.InvalidTerms.selector);
        manager.freezePoolTerms(t);
        vm.stopPrank();
        // Only the Timelock.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        vm.prank(alice);
        manager.freezePoolTerms(_terms());
        vm.prank(timelock);
        manager.freezePoolTerms(_terms());
        assertTrue(manager.termsFrozen());
        assertEq(manager.terms().termsHash, keccak256("initial-pool-parameters-v1"));
        // Never again.
        vm.expectRevert(POLManager.TermsAlreadyFrozen.selector);
        vm.prank(timelock);
        manager.freezePoolTerms(_terms());
    }

    function test_PL03_OpeningNeedsFrozenTermsAndHappensOnce() public {
        vm.expectRevert(POLManager.TermsNotFrozen.selector);
        vm.prank(timelock);
        manager.openInitialPosition(block.timestamp + 1 hours);
        uint256 tokenId = _freezeAndOpen();
        assertEq(tokenId, 1);
        assertEq(manager.positionId(), tokenId);
        // The position belongs to the vault, and the assets left the vault for the venue.
        assertEq(venue.ownerOf(tokenId), address(vault), "the position is the vault's");
        assertEq(IERC20(token0).balanceOf(address(vault)), 0);
        assertEq(IERC20(token1).balanceOf(address(vault)), 0);
        assertEq(IERC20(token0).balanceOf(address(venue)), amount0);
        _checkNothingStranded();
        vm.expectRevert(abi.encodeWithSelector(POLManager.PositionAlreadyOpen.selector, tokenId));
        vm.prank(timelock);
        manager.openInitialPosition(block.timestamp + 1 hours);
        // Only the Timelock opens it.
        assertEq(manager.positionId(), tokenId);
    }

    function test_PL04_TheMinimumsAreRespected() public {
        // The venue takes only 90% of what was asked, below the 95% floor in the frozen terms.
        venue.setUseBps(9_000);
        vm.startPrank(timelock);
        manager.freezePoolTerms(_terms());
        vm.expectRevert(MockPositionManager.TooLittle.selector);
        manager.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(manager.positionId(), 0, "a refused mint leaves no position");
        // The assets are still in the vault and nothing is left approved.
        assertEq(IERC20(token0).balanceOf(address(vault)), amount0);
        _checkNothingStranded();
        // A deadline in the past is refused by the venue too.
        venue.setUseBps(10_000);
        vm.prank(timelock);
        vm.expectRevert(MockPositionManager.Expired.selector);
        manager.openInitialPosition(block.timestamp - 1);
    }

    function test_PL04b_WhatTheVenueDoesNotTakeComesStraightBack() public {
        // The venue takes 96% of what was asked, which still clears the 95% floor in the frozen terms.
        venue.setUseBps(9_600);
        uint256 tokenId = _freezeAndOpen();
        assertEq(tokenId, 1);
        // The 4% the venue left is back in the vault, and no approval survives for it to pull later.
        assertEq(
            IERC20(token0).balanceOf(address(vault)), amount0 - amount0 * 9_600 / 10_000, "the remainder came back"
        );
        assertEq(IERC20(token1).balanceOf(address(vault)), amount1 - amount1 * 9_600 / 10_000);
        assertEq(IERC20(token0).balanceOf(address(manager)), 0);
        assertEq(IERC20(token0).allowance(address(manager), address(venue)), 0, "no approval is left standing");
        assertEq(IERC20(token1).allowance(address(manager), address(venue)), 0, "no approval is left standing");
        _checkNothingStranded();
        // The same on an increase: ask for all of what came back, get 96% in, 4% returned again.
        uint256 spare0 = IERC20(token0).balanceOf(address(vault));
        uint256 spare1 = IERC20(token1).balanceOf(address(vault));
        vm.prank(timelock);
        manager.increaseLiquidity(spare0, spare1, 0, 0, block.timestamp + 1 hours);
        assertEq(IERC20(token0).balanceOf(address(vault)), spare0 - spare0 * 9_600 / 10_000);
        _checkNothingStranded();
    }

    function test_PL05_EveryOperationReturnsToTheVault() public {
        uint256 tokenId = _freezeAndOpen();
        // Fees accrue at the venue; anyone may collect them, and they can only land in the vault.
        venue.accrueFees(tokenId, 3 ether, 1 ether);
        vm.prank(alice);
        (uint256 got0, uint256 got1) = manager.collectFees();
        assertEq(got0, 3 ether);
        assertEq(got1, 1 ether);
        assertEq(IERC20(token0).balanceOf(address(vault)), 3 ether, "fees land in the vault, never with the caller");
        assertEq(IERC20(token1).balanceOf(address(vault)), 1 ether);
        assertEq(IERC20(token0).balanceOf(alice), 0);
        _checkNothingStranded();
        // Taking liquidity out collects to the vault in the same call.
        uint256 before0 = IERC20(token0).balanceOf(address(vault));
        vm.prank(timelock);
        (uint256 out0, uint256 out1) = manager.decreaseLiquidity(1_000, 0, 0, block.timestamp + 1 hours);
        assertEq(out0 + out1, 1_000);
        assertEq(IERC20(token0).balanceOf(address(vault)) - before0, out0);
        _checkNothingStranded();
    }

    function test_PL06_AddingUsesTheVaultsOwnBalances() public {
        uint256 tokenId = _freezeAndOpen();
        MockERC20(token0).mint(address(vault), 10 ether);
        MockERC20(token1).mint(address(vault), 2 ether);
        vm.prank(timelock);
        uint128 liquidity = manager.increaseLiquidity(10 ether, 2 ether, 9 ether, 1 ether, block.timestamp + 1 hours);
        assertEq(liquidity, uint128(12 ether));
        assertEq(IERC20(token0).balanceOf(address(vault)), 0, "the vault's own balance went in");
        (,, uint128 total,,) = venue.positionOf(tokenId);
        assertEq(total, uint128(amount0 + amount1 + 12 ether));
        _checkNothingStranded();
        // Nothing to do is refused rather than sent as an empty call.
        vm.prank(timelock);
        vm.expectRevert(POLManager.NothingToDo.selector);
        manager.increaseLiquidity(0, 0, 0, 0, block.timestamp + 1 hours);
    }

    function test_PL07_NoOperationBeforeAPositionExists() public {
        vm.prank(timelock);
        manager.freezePoolTerms(_terms());
        vm.expectRevert(POLManager.NoPosition.selector);
        manager.collectFees();
        vm.startPrank(timelock);
        vm.expectRevert(POLManager.NoPosition.selector);
        manager.increaseLiquidity(1, 1, 0, 0, block.timestamp + 1 hours);
        vm.expectRevert(POLManager.NoPosition.selector);
        manager.decreaseLiquidity(1, 0, 0, block.timestamp + 1 hours);
        vm.expectRevert(POLManager.NoPosition.selector);
        manager.migratePosition(alice);
        vm.stopPrank();
    }

    function test_PL08_OnlyTheTimelockOperatesAndOnlyTheGuardianPauses() public {
        _freezeAndOpen();
        vm.startPrank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        manager.increaseLiquidity(1, 1, 0, 0, block.timestamp + 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        manager.decreaseLiquidity(1, 0, 0, block.timestamp + 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        manager.migratePosition(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, guardianRole)
        );
        manager.pause();
        vm.stopPrank();
        // The guardian cannot unpause.
        vm.prank(guardian);
        manager.pause();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, adminRole)
        );
        vm.prank(guardian);
        manager.unpause();
        vm.prank(timelock);
        manager.unpause();
    }

    function test_PL09_APausedManagerCanStillGetTheAssetsOut() public {
        uint256 tokenId = _freezeAndOpen();
        venue.accrueFees(tokenId, 5 ether, 0);
        vm.prank(guardian);
        manager.pause();
        // Adding and migrating are stopped.
        vm.startPrank(timelock);
        MockERC20(token0).mint(address(vault), 1 ether);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        manager.increaseLiquidity(1 ether, 0, 0, 0, block.timestamp + 1 hours);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        manager.migratePosition(alice);
        vm.stopPrank();
        // Collecting and taking liquidity out are not: a guardian must not be able to trap the protocol's assets.
        vm.prank(alice);
        (uint256 got0,) = manager.collectFees();
        assertEq(got0, 5 ether);
        vm.prank(timelock);
        (uint256 out0, uint256 out1) = manager.decreaseLiquidity(2_000, 0, 0, block.timestamp + 1 hours);
        assertEq(out0 + out1, 2_000);
        _checkNothingStranded();
    }

    function test_PL10_TheVaultOnlyEverApprovesTheVenueAndOnlyPoolAssets() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        // Only the manager may ask at all.
        vm.expectRevert(MarketLiquidityVault.NotManager.selector);
        vm.prank(timelock);
        vault.sendToManager(IERC20(token0), 1);
        vm.expectRevert(MarketLiquidityVault.NotManager.selector);
        vm.prank(timelock);
        vault.transferPosition(alice, 1);
        // And a token that is not in the pool is refused even to the manager.
        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(MarketLiquidityVault.NotAPoolAsset.selector, address(other)));
        vault.sendToManager(IERC20(address(other)), 1);
        // A position from anywhere else is refused.
        vm.expectRevert(abi.encodeWithSelector(MarketLiquidityVault.NotThePositionManager.selector, alice));
        vm.prank(alice);
        vault.onERC721Received(alice, alice, 1, "");
        // The destination is never a parameter: a pool asset can go to the manager and nowhere else.
        vm.prank(address(manager));
        vault.sendToManager(IERC20(token0), 7 ether);
        assertEq(IERC20(token0).balanceOf(address(manager)), 7 ether);
        assertEq(IERC20(token0).balanceOf(alice), 0);
        assertEq(IERC20(token0).balanceOf(timelock), 0);
    }

    function test_PL11b_ANothingDecreaseAndAMigrationToNobodyAreRefused() public {
        uint256 tokenId = _freezeAndOpen();
        vm.startPrank(timelock);
        vm.expectRevert(POLManager.NothingToDo.selector);
        manager.decreaseLiquidity(0, 0, 0, block.timestamp + 1 hours);
        // The vault refuses to hand the protocol's position to the zero address, so the manager cannot either.
        vm.expectRevert(MarketLiquidityVault.ZeroAddress.selector);
        manager.migratePosition(address(0));
        vm.stopPrank();
        assertEq(venue.ownerOf(tokenId), address(vault), "the position stayed where it was");
        assertEq(manager.positionId(), tokenId);
    }

    function test_PL13_OpeningCreatesThePoolAtTheFrozenPriceAndLengthensItsBuffer() public {
        assertEq(manager.pool(), address(0));
        vm.startPrank(timelock);
        manager.freezePoolTerms(_terms());
        vm.expectEmit(false, false, false, true, address(manager));
        emit POLManager.PoolReady(address(0), PRICE, 720);
        manager.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
        address p = venue.factory().getPool(token0, token1, 3000);
        assertTrue(p != address(0), "the pool exists now");
        assertEq(manager.pool(), p, "and the manager records which pool its position is in");
        (uint160 price,,,, uint16 next,,) = MockV3Pool(p).slot0();
        assertEq(price, PRICE, "created at exactly the frozen price");
        assertEq(next, 720, "with the buffer the terms asked for");
    }

    function test_PL14_APoolSomebodyElsePricedOutsideTheBandIsRefused() public {
        // Anyone can create the pool first; somebody does, at twice the frozen price.
        vm.prank(alice);
        address p = venue.createAndInitializePoolIfNecessary(token0, token1, 3000, PRICE * 2);
        vm.startPrank(timelock);
        manager.freezePoolTerms(_terms());
        vm.expectRevert(
            abi.encodeWithSelector(
                POLManager.PoolPriceOutOfBounds.selector, PRICE * 2, PRICE - PRICE / 20, PRICE + PRICE / 20
            )
        );
        manager.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
        // Nothing moved: the refusal came before any asset left the vault.
        assertEq(IERC20(token0).balanceOf(address(vault)), amount0);
        assertEq(IERC20(token1).balanceOf(address(vault)), amount1);
        assertEq(manager.positionId(), 0);
        // Below the band is refused the same way.
        MockV3Pool(p).setState(PRICE - PRICE / 10, 0, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                POLManager.PoolPriceOutOfBounds.selector, PRICE - PRICE / 10, PRICE - PRICE / 20, PRICE + PRICE / 20
            )
        );
        vm.prank(timelock);
        manager.openInitialPosition(block.timestamp + 1 hours);
        // An empty pool can be moved back for free; once its price is inside the band, the open goes through.
        MockV3Pool(p).setState(PRICE + PRICE / 50, 0, 0);
        vm.prank(timelock);
        uint256 tokenId = manager.openInitialPosition(block.timestamp + 1 hours);
        assertEq(venue.ownerOf(tokenId), address(vault));
        assertEq(manager.pool(), p);
    }

    function test_PL11_MigrationHandsThePositionOnAndOnlyTheTimelockCanDoIt() public {
        uint256 tokenId = _freezeAndOpen();
        MarketLiquidityVault next = new MarketLiquidityVault(_venue(), IERC20(token0), IERC20(token1));
        next.setManager(address(this));
        vm.prank(timelock);
        manager.migratePosition(address(next));
        assertEq(venue.ownerOf(tokenId), address(next), "the position moved to the new vault");
        assertEq(manager.positionId(), 0, "the old manager no longer claims a position");
        // With no position, the old manager can do nothing at all.
        vm.expectRevert(POLManager.NoPosition.selector);
        manager.collectFees();
        _checkNothingStranded();
    }

    function testFuzz_PL12_NothingIsEverStrandedOrMisdirected(uint96 feeSeed0, uint96 feeSeed1, uint64 take) public {
        uint256 tokenId = _freezeAndOpen();
        // The venue can only pay out what it holds, and it holds what the position put in; the smaller side is
        // the binding one, so every draw stays inside it.
        uint256 small = amount0 < amount1 ? amount0 : amount1;
        uint256 fee0 = uint256(feeSeed0) % (small / 4);
        uint256 fee1 = uint256(feeSeed1) % (small / 4);
        venue.accrueFees(tokenId, fee0, fee1);
        vm.prank(alice);
        (uint256 got0, uint256 got1) = manager.collectFees();
        assertEq(got0, fee0);
        assertEq(got1, fee1);
        _checkNothingStranded();
        uint128 liquidity = uint128(uint256(take) % (small / 2) + 1);
        vm.prank(timelock);
        (uint256 out0, uint256 out1) = manager.decreaseLiquidity(liquidity, 0, 0, block.timestamp + 1 hours);
        assertEq(out0 + out1, liquidity);
        // Everything that came out of the venue is in the vault; nothing reached the caller or the manager.
        assertEq(IERC20(token0).balanceOf(address(vault)), uint256(fee0) + out0);
        assertEq(IERC20(token1).balanceOf(address(vault)), uint256(fee1) + out1);
        assertEq(IERC20(token0).balanceOf(alice), 0);
        assertEq(IERC20(token1).balanceOf(timelock), 0);
        _checkNothingStranded();
    }
}
