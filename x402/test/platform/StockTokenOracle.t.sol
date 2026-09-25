// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockStockToken} from "./mocks/MockStockToken.sol";
import {MockV3Factory, MockV3Pool} from "./mocks/MockV3.sol";
import {ChainlinkStockTokenOracle} from "../../src/platform/oracles/ChainlinkStockTokenOracle.sol";
import {IChainlinkFeed} from "../../src/platform/interfaces/IChainlinkFeed.sol";
import {IUniswapV3FactoryLike} from "../../src/platform/interfaces/IUniswapV3.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";

/// @dev The Stock Token oracle's status and price rules: the feed already contains the multiplier, a silent feed or
/// an issuer pause is a halt, and a price is refused unless it is current, while the last one stays readable.
contract StockTokenOracleTest is Test {
    MockStockToken internal nvda;
    MockERC20 internal usdg;
    MockChainlinkFeed internal feed;
    MockV3Factory internal factory;
    MockV3Pool internal pool;
    ChainlinkStockTokenOracle internal oracle;
    int24 internal tick;

    function setUp() public {
        vm.warp(1_800_000_000);
        nvda = new MockStockToken("NVIDIA", "NVDA");
        usdg = new MockERC20("Global Dollar", "USDG", 6);
        // $180 a token: 180e6 USDG atoms per 1e18 NVDA atoms.
        feed = new MockChainlinkFeed(8, 180e8);
        factory = new MockV3Factory();
        pool = MockV3Pool(factory.createPool(address(nvda), address(usdg), 500));
        // 180e6 per 1e18 is 1.8e-10 per atom when NVDA is token0 (tick -224,392), the reciprocal otherwise.
        tick = address(nvda) < address(usdg) ? int24(-224_392) : int24(224_392);
        pool.initialize(TickPrice.sqrtPriceX96(tick), tick);
        pool.setState(TickPrice.sqrtPriceX96(tick), tick, 1e18);
        pool.setBufferSeconds(1 hours);
        oracle = new ChainlinkStockTokenOracle(_config());
        vm.warp(block.timestamp + 30 minutes);
        feed.set(180e8, block.timestamp);
    }

    function _config() internal view returns (ChainlinkStockTokenOracle.Config memory) {
        return ChainlinkStockTokenOracle.Config({
            token: address(nvda),
            feed: IChainlinkFeed(address(feed)),
            unitUsd: IChainlinkFeed(address(0)),
            sequencer: IChainlinkFeed(address(0)),
            sequencerGrace: 0,
            factory: IUniswapV3FactoryLike(address(factory)),
            unit: address(usdg),
            fee: 500,
            maxFeedAge: 1 hours,
            poolWindow: 30 minutes
        });
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploy(ChainlinkStockTokenOracle.Config memory c) external returns (ChainlinkStockTokenOracle) {
        return new ChainlinkStockTokenOracle(c);
    }

    function test_SO01_ConstructorRefusesWhatItCannotRead() public {
        ChainlinkStockTokenOracle.Config memory c = _config();
        c.feed = IChainlinkFeed(address(0));
        vm.expectRevert(ChainlinkStockTokenOracle.ZeroAddress.selector);
        this.deploy(c);
        c = _config();
        c.unit = address(nvda);
        vm.expectRevert(ChainlinkStockTokenOracle.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.fee = 2500;
        vm.expectRevert(ChainlinkStockTokenOracle.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.token = address(new MockERC20("Six", "SIX", 6));
        vm.expectRevert(ChainlinkStockTokenOracle.InvalidConfig.selector);
        this.deploy(c);
    }

    function test_SO02_TheFeedAlreadyContainsTheMultiplierSoNothingIsLeftToApply() public {
        nvda.setMultiplier(1.000775e18); // dividends reinvested
        (uint256 multiplier, bool included) = oracle.corporateMultiplier();
        assertEq(multiplier, 1e18, "nothing left to apply");
        assertTrue(included);
        assertEq(oracle.tokenMultiplier(), 1.000775e18, "the token's own multiplier stays readable, for disclosure");
    }

    function test_SO03_ACurrentPriceIsValidAndInTheUnitsTheManagerCompares() public view {
        (uint256 value, bool valid) = oracle.price();
        assertTrue(valid);
        assertEq(value, 180e18, "settlement units per whole token, at 1e18");
        assertEq(oracle.unitAtomsPerToken(), 180e6, "and in settlement atoms, for the venue");
        assertApproxEqRel(oracle.poolPrice(), 180e18, 1e15, "the pool's half-hour mean in the same units");
        assertTrue(oracle.assetValid());
        assertTrue(oracle.venueValid());
        assertFalse(oracle.halted());
    }

    function test_SO04_ASilentFeedIsAHaltAndARefusedPriceButTheLastPriceStaysReadable() public {
        // The market closed: Friday's close, sixty-five hours ago.
        feed.set(180e8, block.timestamp - 65 hours);
        (uint256 value, bool valid) = oracle.price();
        assertFalse(valid);
        assertEq(value, 180e18);
        assertTrue(oracle.halted(), "no new risk while the market is closed");
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        oracle.unitAtomsPerToken();
        (uint256 atoms, uint64 at) = oracle.lastUnitAtomsPerToken();
        assertEq(atoms, 180e6, "a position held over the weekend is still valued, at the last close");
        assertEq(at, block.timestamp - 65 hours, "and says when that was");
    }

    function test_SO05_AnIssuerPauseIsAHaltAndMakesTheAssetInvalid() public {
        nvda.setOraclePaused(true); // a corporate action is being applied
        assertTrue(oracle.halted());
        assertFalse(oracle.assetValid());
        (, bool valid) = oracle.price();
        assertFalse(valid);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        oracle.unitAtomsPerToken();
    }

    function test_SO06_ABrokenFeedIsNoPriceRatherThanARevertInTheHealthReport() public {
        feed.set(0, block.timestamp);
        (uint256 value, bool valid) = oracle.price();
        assertEq(value, 0);
        assertFalse(valid);
        assertTrue(oracle.halted());
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        oracle.lastUnitAtomsPerToken();
    }

    /// @dev A negative answer is no price at all; read as an unsigned number it would be an enormous one.
    function test_SO12_ANegativeAnswerIsNoPrice() public {
        feed.set(-1, block.timestamp);
        (uint256 value, bool valid) = oracle.price();
        assertEq(value, 0);
        assertFalse(valid);
        assertTrue(oracle.halted());
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        oracle.lastUnitAtomsPerToken();
    }

    function test_SO07_ThePoolPriceFallsBackToSpotWhereThePoolKeepsLess() public {
        pool.setBufferSeconds(0);
        assertApproxEqRel(oracle.poolPrice(), 180e18, 1e15);
        // An empty pool is not a venue.
        pool.setState(TickPrice.sqrtPriceX96(tick), tick, 0);
        assertFalse(oracle.venueValid());
    }

    function test_SO08_ASequencerFeedNeedsAGraceAndIsHonoured() public {
        MockChainlinkFeed sequencer = new MockChainlinkFeed(0, 0);
        ChainlinkStockTokenOracle.Config memory c = _config();
        c.sequencer = IChainlinkFeed(address(sequencer));
        vm.expectRevert(ChainlinkStockTokenOracle.InvalidConfig.selector);
        this.deploy(c);
        c.sequencerGrace = 1 hours;
        sequencer.setStartedAt(block.timestamp - 2 hours);
        ChainlinkStockTokenOracle o = this.deploy(c);
        (, bool valid) = o.price();
        assertTrue(valid, "up for longer than the grace");
        // Back for less than the grace, then down, then unreadable: never a valid price.
        sequencer.setStartedAt(block.timestamp - 10 minutes);
        (, valid) = o.price();
        assertFalse(valid);
        sequencer.set(1, block.timestamp);
        (, valid) = o.price();
        assertFalse(valid);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        o.unitAtomsPerToken();
        sequencer.set(0, block.timestamp);
        sequencer.setStartedAt(block.timestamp - 2 hours);
        sequencer.setReverting(true);
        (, valid) = o.price();
        assertFalse(valid);
    }

    function test_SO09_TheUnitFeedDividesThePriceAndDatesIt() public {
        MockChainlinkFeed unitUsd = new MockChainlinkFeed(8, 1.00005e8);
        ChainlinkStockTokenOracle.Config memory c = _config();
        c.unitUsd = IChainlinkFeed(address(unitUsd));
        ChainlinkStockTokenOracle o = this.deploy(c);
        unitUsd.set(1.00005e8, block.timestamp - 10 minutes);
        (uint256 atoms, uint64 at) = o.lastUnitAtomsPerToken();
        assertEq(atoms, (uint256(180e18) * 1e18 / 1.00005e18) * 1e6 / 1e18, "a dollar is a little less than one unit");
        assertEq(at, block.timestamp - 10 minutes, "the older of the two answers");
        // A unit feed that answers nothing, or cannot be read, leaves no price at all.
        unitUsd.set(0, block.timestamp);
        (, bool valid) = o.price();
        assertFalse(valid);
        unitUsd.set(1e8, block.timestamp);
        unitUsd.setReverting(true);
        vm.expectRevert(ChainlinkStockTokenOracle.PriceUnavailable.selector);
        o.lastUnitAtomsPerToken();
    }

    function test_SO10_AFeedThatRevertsOrSpeaksFromTheFutureIsReadSafely() public {
        feed.setReverting(true);
        (uint256 value, bool valid) = oracle.price();
        assertEq(value, 0);
        assertFalse(valid);
        assertTrue(oracle.halted(), "no reading is no trading");
        feed.setReverting(false);
        // Stamped ahead of the chain's clock: as fresh as an answer can be, not refused.
        feed.set(180e8, block.timestamp + 30);
        (, valid) = oracle.price();
        assertTrue(valid);
        (, uint64 at) = oracle.lastUnitAtomsPerToken();
        assertEq(at, block.timestamp);
        // A round with no time is no answer.
        feed.set(180e8, 0);
        (value,) = oracle.price();
        assertEq(value, 0);
    }

    function test_SO11_ATokenWithoutTheIssuerPauseOrWithoutCodeAndAFeedOfManyDecimals() public {
        // A token without `oraclePaused` has no issuer pause to honour.
        MockERC20 plain = new MockERC20("Plain", "PLN", 18);
        MockV3Pool p = MockV3Pool(factory.createPool(address(plain), address(usdg), 500));
        p.initialize(TickPrice.sqrtPriceX96(tick), tick);
        ChainlinkStockTokenOracle.Config memory c = _config();
        c.token = address(plain);
        ChainlinkStockTokenOracle o = this.deploy(c);
        assertTrue(o.assetValid());
        assertFalse(o.halted());
        // A token whose code is gone is not an asset.
        vm.etch(address(plain), "");
        assertFalse(o.assetValid());
        // No pool at all prices at zero rather than reverting inside a health report.
        MockStockToken other = new MockStockToken("Other", "OTH");
        c.token = address(other);
        ChainlinkStockTokenOracle unpooled = this.deploy(c);
        assertEq(unpooled.poolPrice(), 0);
        assertFalse(unpooled.venueValid());
        // A 20-decimal feed is scaled down to 1e18, not up.
        MockChainlinkFeed wide = new MockChainlinkFeed(20, 180e20);
        c = _config();
        c.feed = IChainlinkFeed(address(wide));
        (uint256 value,) = this.deploy(c).price();
        assertEq(value, 180e18);
    }
}
