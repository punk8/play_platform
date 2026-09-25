// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockPositionManager} from "./mocks/MockPositionManager.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {MockSwapRouter} from "./mocks/MockSwapRouter.sol";
import {MockV3Pool} from "./mocks/MockV3.sol";
import {ChainlinkStockTokenOracle} from "../../src/platform/oracles/ChainlinkStockTokenOracle.sol";
import {UniswapV3StockTokenVenue} from "../../src/platform/venues/UniswapV3StockTokenVenue.sol";
import {IChainlinkFeed} from "../../src/platform/interfaces/IChainlinkFeed.sol";
import {IPositionManager} from "../../src/platform/interfaces/IPositionManager.sol";
import {ISwapRouter02Like, IUniswapV3FactoryLike} from "../../src/platform/interfaces/IUniswapV3.sol";
import {PositionMath} from "../../src/platform/lib/PositionMath.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";

/// @dev External entry points for the position arithmetic.
contract PositionMathHarness {
    function amounts(uint160 p, uint160 a, uint160 b, uint128 l) external pure returns (uint256, uint256) {
        return PositionMath.amountsForLiquidity(p, a, b, l);
    }

    function sqrtFromPrice(uint256 price) external pure returns (uint160) {
        return PositionMath.sqrtPriceFromPrice(price);
    }

    function sell0(uint160 p, uint128 l, uint256 x, uint24 fee) external pure returns (uint256) {
        return PositionMath.sellToken0(p, l, x, fee);
    }

    function sell1(uint160 p, uint128 l, uint256 y, uint24 fee) external pure returns (uint256) {
        return PositionMath.sellToken1(p, l, y, fee);
    }
}

/// @dev The Stock Token venue's own rules against mocks of the position manager, the pool and the router; the fork
/// test (`fork/StockVenueFork.t.sol`) runs the same contract through the real ones on chain 4663.
contract StockTokenVenueTest is Test {
    uint24 constant FEE = 500;
    uint256 constant PRICE_ATOMS = 180e6; // USDG atoms per whole NVDA

    MockERC20 internal usdg;
    MockStockToken internal nvda;
    MockPositionManager internal npm;
    MockV3Pool internal pool;
    MockChainlinkFeed internal feed;
    MockSwapRouter internal router;
    ChainlinkStockTokenOracle internal oracle;
    UniswapV3StockTokenVenue internal venue;
    PositionMathHarness internal math;
    int24 internal tick;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdg = new MockERC20("Global Dollar", "USDG", 6);
        nvda = new MockStockToken("NVIDIA", "NVDA");
        npm = new MockPositionManager();
        tick = address(nvda) < address(usdg) ? int24(-224_392) : int24(224_392);
        pool = MockV3Pool(npm.factory().createPool(address(nvda), address(usdg), FEE));
        pool.initialize(TickPrice.sqrtPriceX96(tick), tick);
        pool.setState(TickPrice.sqrtPriceX96(tick), tick, 1e18);
        feed = new MockChainlinkFeed(8, 180e8);
        router = new MockSwapRouter();
        // Fills exactly at the feed both ways; a test that wants a worse fill changes one side.
        router.setPairPrice(address(usdg), address(nvda), PRICE_ATOMS);
        router.setPairPrice(address(nvda), address(usdg), uint256(1e36) / PRICE_ATOMS);
        nvda.mint(address(router), 1_000_000e18);
        usdg.mint(address(router), 1_000_000_000e6);
        oracle = new ChainlinkStockTokenOracle(
            ChainlinkStockTokenOracle.Config({
                token: address(nvda),
                feed: IChainlinkFeed(address(feed)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                factory: IUniswapV3FactoryLike(address(npm.factory())),
                unit: address(usdg),
                fee: FEE,
                maxFeedAge: 1 hours,
                poolWindow: 30 minutes
            })
        );
        venue = new UniswapV3StockTokenVenue(_config());
        math = new PositionMathHarness();
        usdg.mint(address(this), 1_000_000e6);
        usdg.approve(address(venue), type(uint256).max);
    }

    function _config() internal view returns (UniswapV3StockTokenVenue.Config memory) {
        return UniswapV3StockTokenVenue.Config({
            adapter: address(this),
            positionManager: IPositionManager(address(npm)),
            router: ISwapRouter02Like(address(router)),
            asset: IERC20(address(usdg)),
            stock: IERC20(address(nvda)),
            fee: FEE,
            oracle: oracle,
            maxSlippageBps: 100
        });
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploy(UniswapV3StockTokenVenue.Config memory c) external returns (UniswapV3StockTokenVenue) {
        return new UniswapV3StockTokenVenue(c);
    }

    function test_SVU01_TheVenueTheOracleAndThePositionManagerMustAgree() public {
        UniswapV3StockTokenVenue.Config memory c = _config();
        c.adapter = address(0);
        vm.expectRevert(UniswapV3StockTokenVenue.ZeroAddress.selector);
        this.deploy(c);
        c = _config();
        c.maxSlippageBps = 0;
        vm.expectRevert(UniswapV3StockTokenVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.fee = 3000; // not the oracle's pool
        vm.expectRevert(UniswapV3StockTokenVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.asset = IERC20(address(new MockERC20("Other", "OTH", 6)));
        vm.expectRevert(UniswapV3StockTokenVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.positionManager = IPositionManager(address(new MockPositionManager())); // another factory
        vm.expectRevert(UniswapV3StockTokenVenue.InvalidConfig.selector);
        this.deploy(c);
        // The widest range the tier allows.
        assertEq(venue.TICK_LOWER(), -887_270);
        assertEq(venue.TICK_UPPER(), 887_270);
    }

    function test_SVU02_OnlyTheAdapter() public {
        vm.startPrank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSelector(UniswapV3StockTokenVenue.OnlyAdapter.selector, address(0xBAD)));
        venue.addLiquidity(1_000e6, 0);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3StockTokenVenue.OnlyAdapter.selector, address(0xBAD)));
        venue.removeLiquidity(1, 0);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3StockTokenVenue.OnlyAdapter.selector, address(0xBAD)));
        venue.collectFees();
        vm.stopPrank();
        // It takes positions from its own position manager and from nothing else.
        vm.expectRevert(abi.encodeWithSelector(UniswapV3StockTokenVenue.NotThePositionManager.selector, address(this)));
        venue.onERC721Received(address(0), address(0), 1, "");
    }

    function test_SVU03_AddingMintsOnceThenAddsAndKeepsNothing() public {
        uint256 before = usdg.balanceOf(address(this));
        uint256 first = venue.addLiquidity(10_000e6, 0);
        assertGt(first, 0);
        uint256 id = venue.positionId();
        assertGt(id, 0, "the first deposit mints the position");
        uint256 second = venue.addLiquidity(4_000e6, 0);
        assertGt(second, 0);
        assertEq(venue.positionId(), id, "later deposits add to the same position");
        assertEq(usdg.balanceOf(address(venue)), 0, "the venue keeps no settlement asset");
        assertEq(nvda.balanceOf(address(venue)), 0, "and no stock");
        assertLe(before - usdg.balanceOf(address(this)), 14_000e6);
        assertEq(venue.valueOf(0), 0);
        assertGt(venue.valueOf(first + second), 0);
    }

    function test_SVU03b_WhatThePoolDoesNotTakeIsSoldBackOrReturnedTheSameCall() public {
        // The position manager takes 90% of each side: some stock and some settlement asset are left over.
        npm.setUseBps(9_000);
        uint256 before = usdg.balanceOf(address(this));
        venue.addLiquidity(10_000e6, 0);
        assertEq(nvda.balanceOf(address(venue)), 0, "the stock left over was sold back");
        assertEq(usdg.balanceOf(address(venue)), 0, "and the settlement asset went back to the adapter");
        assertLt(before - usdg.balanceOf(address(this)), 10_000e6, "so less than the whole ticket was spent");
    }

    function test_SVU04_EnteringIsRefusedWhenTheFeedOrThePoolCannotBeTrusted() public {
        vm.expectRevert(UniswapV3StockTokenVenue.NothingToAdd.selector);
        venue.addLiquidity(1, 0);
        // A pool more than 1% off the feed.
        feed.set(int256(185e8), block.timestamp);
        vm.expectPartialRevert(UniswapV3StockTokenVenue.PoolOffOracle.selector);
        venue.addLiquidity(1_000e6, 0);
        // A feed silent past its age: the market is closed.
        feed.set(int256(180e8), block.timestamp - 2 hours);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        venue.addLiquidity(1_000e6, 0);
        // A position worth less than the caller's floor.
        feed.set(int256(180e8), block.timestamp);
        vm.expectPartialRevert(UniswapV3StockTokenVenue.BelowMinimum.selector);
        venue.addLiquidity(1_000e6, type(uint256).max);
    }

    function test_SVU05_LeavingNeverWaitsOnTheFeedAndStatesWhatItCost() public {
        vm.expectRevert(UniswapV3StockTokenVenue.NoPosition.selector);
        venue.removeLiquidity(1, 0);
        venue.addLiquidity(10_000e6, 0);
        // The mock position manager pays half of any liquidity from each side, so the slices here stay small enough
        // for both of its balances; the real venue's arithmetic is the fork test's.
        uint256 slice = 2e9;
        // The router now pays 2% less for stock than the feed says it is worth, and the feed has gone silent.
        router.setPairPrice(address(nvda), address(usdg), (uint256(1e36) / PRICE_ATOMS) * 102 / 100);
        feed.set(int256(180e8), block.timestamp - 3 hours);
        vm.expectPartialRevert(UniswapV3StockTokenVenue.BelowMinimum.selector);
        venue.removeLiquidity(slice, type(uint256).max);
        // A whole NVDA owed to the position, so the stock side of the exit is large enough to price.
        bool stockIs0 = address(nvda) < address(usdg);
        uint256 id = venue.positionId();
        npm.accrueFees(id, stockIs0 ? 1e18 : 0, stockIs0 ? 0 : 1e18);
        uint256 before = usdg.balanceOf(address(this));
        (uint256 proceeds, uint256 costs) = venue.removeLiquidity(slice, 0);
        assertEq(usdg.balanceOf(address(this)) - before, proceeds, "every atom reported arrived, on a silent feed");
        assertApproxEqRel(
            costs, PRICE_ATOMS * 2 / 102, 1e15, "the 2% the sale gave up against the last published price"
        );
        // With no price at all, the cost is simply not stated.
        npm.accrueFees(id, stockIs0 ? 1e18 : 0, stockIs0 ? 0 : 1e18);
        feed.set(0, block.timestamp);
        (, costs) = venue.removeLiquidity(slice, 0);
        assertEq(costs, 0);
        // A removal of nothing still sweeps what the position owes, and nothing is left behind.
        (proceeds,) = venue.removeLiquidity(0, 0);
        assertEq(proceeds, 0);
        assertEq(usdg.balanceOf(address(venue)), 0);
        assertEq(nvda.balanceOf(address(venue)), 0);
    }

    function test_SVU06_FeesComeHomeInTheSettlementAsset() public {
        assertEq(venue.collectFees(), 0, "no position, no fees");
        venue.addLiquidity(10_000e6, 0);
        uint256 id = venue.positionId();
        bool stockIs0 = address(nvda) < address(usdg);
        npm.accrueFees(id, stockIs0 ? 1e17 : 5e6, stockIs0 ? 5e6 : 1e17);
        uint256 before = usdg.balanceOf(address(this));
        uint256 fees = venue.collectFees();
        assertEq(fees, 5e6 + (1e17 * PRICE_ATOMS) / 1e18, "the stock side sold at the feed, plus the settlement side");
        assertEq(usdg.balanceOf(address(this)) - before, fees);
    }

    function test_SVU07_AnExitQuoteNeedsAPoolWithLiquidity() public {
        (bool routable, uint256 proceeds) = venue.quoteRemove(0);
        assertTrue(routable);
        assertEq(proceeds, 0);
        uint256 liquidity = venue.addLiquidity(10_000e6, 0);
        (routable, proceeds) = venue.quoteRemove(liquidity);
        assertTrue(routable);
        assertGt(proceeds, 0);
        pool.setState(TickPrice.sqrtPriceX96(tick), tick, 0);
        (routable,) = venue.quoteRemove(liquidity);
        assertFalse(routable, "an empty pool is no route out");
        // An instrument whose pool does not exist yet has no route at all.
        MockStockToken other = new MockStockToken("Other", "OTH");
        ChainlinkStockTokenOracle unpooled = new ChainlinkStockTokenOracle(
            ChainlinkStockTokenOracle.Config({
                token: address(other),
                feed: IChainlinkFeed(address(feed)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                factory: IUniswapV3FactoryLike(address(npm.factory())),
                unit: address(usdg),
                fee: FEE,
                maxFeedAge: 1 hours,
                poolWindow: 30 minutes
            })
        );
        UniswapV3StockTokenVenue.Config memory c = _config();
        c.stock = IERC20(address(other));
        c.oracle = unpooled;
        (routable, proceeds) = this.deploy(c).quoteRemove(1e18);
        assertFalse(routable);
        assertEq(proceeds, 0);
    }

    function test_SVU08_PositionMath() public {
        uint160 a = TickPrice.sqrtPriceX96(-600);
        uint160 b = TickPrice.sqrtPriceX96(600);
        uint160 mid = TickPrice.sqrtPriceX96(0);
        (uint256 x, uint256 y) = math.amounts(mid, a, b, 1e18);
        assertGt(x, 0);
        assertGt(y, 0);
        (x, y) = math.amounts(TickPrice.sqrtPriceX96(-1000), a, b, 1e18);
        assertEq(y, 0, "below the range: all token0");
        (x, y) = math.amounts(TickPrice.sqrtPriceX96(1000), a, b, 1e18);
        assertEq(x, 0, "above the range: all token1");
        vm.expectRevert(PositionMath.InvalidRange.selector);
        math.amounts(mid, b, a, 1e18);
        // At price 1 the square root is 2^96.
        assertApproxEqRel(math.sqrtFromPrice(1e18), uint160(1 << 96), 1e6);
        // Selling into constant liquidity returns less than the price times the amount, and less still after a fee.
        uint256 out = math.sell0(mid, 1e24, 1e18, 0);
        assertLt(out, 1e18);
        assertGt(out, 0.99e18);
        assertLt(math.sell0(mid, 1e24, 1e18, 3000), out);
        uint256 back = math.sell1(mid, 1e24, 1e18, 0);
        assertLt(back, 1e18);
        assertGt(back, 0.99e18);
        assertEq(math.sell0(mid, 0, 1e18, 0), 0);
        assertEq(math.sell1(mid, 1e24, 0, 0), 0);
    }
}
