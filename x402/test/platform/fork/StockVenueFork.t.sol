// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockChainlinkFeed} from "../mocks/MockChainlinkFeed.sol";
import {StockTokenLPAdapter} from "../../../src/platform/StockTokenLPAdapter.sol";
import {IStrategyAdapter} from "../../../src/platform/interfaces/IStrategyAdapter.sol";
import {IStockTokenVenue, IStockTokenOracle} from "../../../src/platform/interfaces/IStockTokenVenue.sol";
import {IPositionManager} from "../../../src/platform/interfaces/IPositionManager.sol";
import {IChainlinkFeed} from "../../../src/platform/interfaces/IChainlinkFeed.sol";
import {
    ISwapRouter02Like,
    IUniswapV3FactoryLike,
    IUniswapV3PoolLike
} from "../../../src/platform/interfaces/IUniswapV3.sol";
import {ChainlinkStockTokenOracle} from "../../../src/platform/oracles/ChainlinkStockTokenOracle.sol";
import {UniswapV3StockTokenVenue} from "../../../src/platform/venues/UniswapV3StockTokenVenue.sol";
import {TickPrice} from "../../../src/platform/lib/TickPrice.sol";

/// @dev The Stock Token venue against Robinhood Chain mainnet (4663): the real NVDA Stock Token (ERC-8056, with its
/// issuer pause), the real NVDA/USDG 0.05% pool, the real position manager and SwapRouter02, driven through the real
/// `StockTokenLPAdapter` with this test standing in for the strategy manager. The Chainlink per-token feed is
/// replaced by a mock set to the pool's own price: the feed addresses for Stock Tokens are not in Chainlink's
/// public directory for this chain, and the venue's arithmetic is the thing under test.
///
/// Skipped unless `MAINNET_FORK_RPC_URL` is set.
contract StockVenueForkTest is Test {
    address internal constant FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address internal constant NPM = 0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3;
    address internal constant ROUTER = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    uint24 internal constant FEE = 500;

    bool internal offline;
    address internal trader = address(0x7EADE5);
    MockChainlinkFeed internal feed;
    ChainlinkStockTokenOracle internal oracle;
    UniswapV3StockTokenVenue internal venue;
    StockTokenLPAdapter internal adapter;
    uint256 internal priceAtoms;

    function setUp() public {
        string memory url = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            offline = true;
            return;
        }
        vm.createSelectFork(url);
        address p = IUniswapV3FactoryLike(FACTORY).getPool(NVDA, USDG, FEE);
        (, int24 tick,,,,,) = IUniswapV3PoolLike(p).slot0();
        priceAtoms = TickPrice.quoteAtTick(tick, 1e18, NVDA, USDG);
        // The pool's own price as the feed's answer: 8-decimal dollars from 6-decimal USDG atoms.
        feed = new MockChainlinkFeed(8, int256(priceAtoms * 100));
        oracle = new ChainlinkStockTokenOracle(
            ChainlinkStockTokenOracle.Config({
                token: NVDA,
                feed: IChainlinkFeed(address(feed)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                factory: IUniswapV3FactoryLike(FACTORY),
                unit: USDG,
                fee: FEE,
                maxFeedAge: 1 hours,
                poolWindow: 30 minutes
            })
        );
        // The venue names its adapter and the adapter names its venue: the adapter's address is taken from the
        // deployer's next nonce, as the deployment plan does for every contract.
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        venue = new UniswapV3StockTokenVenue(
            UniswapV3StockTokenVenue.Config({
                adapter: predicted,
                positionManager: IPositionManager(NPM),
                router: ISwapRouter02Like(ROUTER),
                asset: IERC20(USDG),
                stock: IERC20(NVDA),
                fee: FEE,
                oracle: oracle,
                maxSlippageBps: 100
            })
        );
        adapter = new StockTokenLPAdapter(
            address(this),
            IERC20(USDG),
            keccak256("NVDA"),
            IStockTokenVenue(address(venue)),
            IStockTokenOracle(address(oracle))
        );
        assertEq(address(adapter), predicted);
        deal(USDG, address(this), 100_000e6);
    }

    modifier onFork() {
        if (offline) {
            vm.skip(true, "set MAINNET_FORK_RPC_URL to run the chain 4663 fork checks; they are an explicit act");
            return;
        }
        _;
    }

    function _enter(uint256 amount) internal returns (uint256 spent) {
        IERC20(USDG).transfer(address(adapter), amount);
        spent = adapter.enter(amount, (amount * 99) / 100);
    }

    function _nothingLeftBehind() internal view {
        assertEq(IERC20(USDG).balanceOf(address(venue)), 0, "the venue keeps no settlement asset");
        assertEq(IERC20(NVDA).balanceOf(address(venue)), 0, "and no stock");
        assertEq(IERC20(USDG).balanceOf(address(adapter)), 0, "the adapter keeps nothing either");
    }

    function test_SV01_ARoundTripThroughTheRealPool() public onFork {
        uint256 before = IERC20(USDG).balanceOf(address(this));
        uint256 spent = _enter(10_000e6);
        assertGe(spent, 9_990e6, "nearly all of it went to work; the rest came straight back");
        assertApproxEqRel(adapter.positionValue(), spent, 0.003e18, "valued at the feed, within the half-swap's cost");
        _nothingLeftBehind();
        (bool routable, uint256 quoted) = adapter.exitQuote();
        assertTrue(routable);
        assertApproxEqRel(quoted, adapter.positionValue(), 0.003e18, "leaving is quoted within the pool's cost");

        (uint256 proceeds, uint256 costs, uint256 fees) = adapter.exit(10_000, 0);
        assertEq(fees, 0, "fees arrive in the same transfer as the proceeds");
        assertEq(IERC20(USDG).balanceOf(address(this)), before - spent + proceeds, "every atom reported arrived");
        assertApproxEqRel(proceeds, quoted, 0.002e18, "the exit came in where it was quoted");
        assertGt(costs, 0, "selling the stock side cost the pool's fee");
        assertLt(spent - proceeds, 30e6, "a full round trip costs a few dollars on ten thousand");
        assertEq(adapter.liquidity(), 0);
        _nothingLeftBehind();
    }

    function test_SV02_APoolAwayFromTheFeedIsNotDepositedInto() public onFork {
        feed.set(int256((priceAtoms * 103) / 100) * 100, block.timestamp); // the feed 3% above the pool
        IERC20(USDG).transfer(address(adapter), 1_000e6);
        vm.expectPartialRevert(UniswapV3StockTokenVenue.PoolOffOracle.selector);
        adapter.enter(1_000e6, 0);
    }

    function test_SV03_AClosedMarketStopsEnteringAndNeverStopsLeaving() public onFork {
        _enter(5_000e6);
        vm.warp(block.timestamp + 3 hours); // the feed has not spoken for three hours
        assertTrue(adapter.health().halted);
        IERC20(USDG).transfer(address(adapter), 1_000e6);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        adapter.enter(1_000e6, 0);
        (uint256 proceeds,,) = adapter.exit(10_000, 0);
        assertGt(proceeds, 4_900e6, "the exit went through on a stale feed");
        _nothingLeftBehindExceptTheRefusedTicket();
    }

    function test_SV04_AnIssuerPauseStopsEnteringAndNeverStopsLeaving() public onFork {
        _enter(5_000e6);
        vm.mockCall(NVDA, abi.encodeWithSignature("oraclePaused()"), abi.encode(true));
        IStrategyAdapter.Health memory h = adapter.health();
        assertTrue(h.halted);
        assertFalse(h.assetValid);
        IERC20(USDG).transfer(address(adapter), 1_000e6);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        adapter.enter(1_000e6, 0);
        (uint256 proceeds,,) = adapter.exit(10_000, 0);
        assertGt(proceeds, 4_900e6);
    }

    function test_SV05_ThePoolsFeesComeHomeWithTheExit() public onFork {
        _enter(20_000e6);
        uint256 valueBefore = adapter.positionValue();
        // Traders churn the pool: 200,000 USDG of NVDA bought and sold back, ten times.
        deal(USDG, trader, 200_000e6);
        vm.startPrank(trader);
        IERC20(USDG).approve(ROUTER, type(uint256).max);
        IERC20(NVDA).approve(ROUTER, type(uint256).max);
        for (uint256 i = 0; i < 10; i++) {
            uint256 got = ISwapRouter02Like(ROUTER)
                .exactInput(
                    ISwapRouter02Like.ExactInputParams({
                        path: abi.encodePacked(USDG, FEE, NVDA),
                        recipient: trader,
                        amountIn: 20_000e6,
                        amountOutMinimum: 0
                    })
                );
            ISwapRouter02Like(ROUTER)
                .exactInput(
                    ISwapRouter02Like.ExactInputParams({
                        path: abi.encodePacked(NVDA, FEE, USDG), recipient: trader, amountIn: got, amountOutMinimum: 0
                    })
                );
        }
        vm.stopPrank();
        uint256 before = IERC20(USDG).balanceOf(address(this));
        (uint256 proceeds,,) = adapter.exit(10_000, 0);
        assertEq(IERC20(USDG).balanceOf(address(this)) - before, proceeds);
        // The position earned its share of 0.05% on 400,000 of volume; the churn left the price where it was.
        assertGt(proceeds, valueBefore - 20e6, "fees offset what leaving costs");
        _nothingLeftBehind();
    }

    function _nothingLeftBehindExceptTheRefusedTicket() internal view {
        assertEq(IERC20(USDG).balanceOf(address(venue)), 0);
        assertEq(IERC20(NVDA).balanceOf(address(venue)), 0);
        // The test sent the refused ticket outside any call of the manager's, so to the adapter it is a stranger's
        // transfer: the exit moves only its own proceeds and leaves it where it was sent. (The real manager sends
        // and enters in one call, so a refused entry takes its ticket back with it.)
        assertEq(IERC20(USDG).balanceOf(address(adapter)), 1_000e6);
    }
}
