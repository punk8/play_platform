// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockV3Factory, MockV3Pool} from "./mocks/MockV3.sol";
import {PotPriceOracle} from "../../src/platform/oracles/PotPriceOracle.sol";
import {FeedReader} from "../../src/platform/oracles/FeedReader.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";
import {IChainlinkFeed} from "../../src/platform/interfaces/IChainlinkFeed.sol";
import {IUniswapV3FactoryLike} from "../../src/platform/interfaces/IUniswapV3.sol";

/// @dev The POT price oracle: the pool's own buffer for a window it covers, checkpoints for one it does not, times
/// Chainlink's ETH/USD, in settlement-asset atoms per whole POT.
contract PotPriceOracleTest is Test {
    MockV3Factory internal factory;
    MockERC20 internal pot;
    MockERC20 internal weth;
    MockChainlinkFeed internal ethUsd;
    PotPriceOracle internal oracle;
    MockV3Pool internal pool;

    /// @dev About 1e-5 WETH per POT, whichever way round the pair sorts.
    int24 internal potTick;
    uint32 internal constant SPACING = 1 hours;
    uint256 internal constant FEED_AGE = 1 days + 1 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        factory = new MockV3Factory();
        pot = new MockERC20("Playpot", "POT", 18);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        ethUsd = new MockChainlinkFeed(8, 2730.68e8);
        potTick = address(pot) < address(weth) ? int24(-115_136) : int24(115_136);
        oracle = new PotPriceOracle(_config());
    }

    function _config() internal view returns (PotPriceOracle.Config memory) {
        return PotPriceOracle.Config({
            factory: IUniswapV3FactoryLike(address(factory)),
            pot: address(pot),
            weth: address(weth),
            fee: 3000,
            ethUsd: IChainlinkFeed(address(ethUsd)),
            unitUsd: IChainlinkFeed(address(0)),
            sequencer: IChainlinkFeed(address(0)),
            sequencerGrace: 0,
            unitDecimals: 6,
            maxFeedAge: FEED_AGE,
            checkpointSpacing: SPACING
        });
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploy(PotPriceOracle.Config memory c) external returns (PotPriceOracle) {
        return new PotPriceOracle(c);
    }

    function _createPool(uint32 buffer) internal {
        pool = MockV3Pool(factory.createPool(address(pot), address(weth), 3000));
        pool.initialize(TickPrice.sqrtPriceX96(potTick), potTick);
        pool.setState(TickPrice.sqrtPriceX96(potTick), potTick, 5e21);
        pool.setBufferSeconds(buffer);
    }

    /// @dev The pool at `tick` from now on, as a trade would leave it.
    function _move(int24 tick) internal {
        pool.setState(TickPrice.sqrtPriceX96(tick), tick, 5e21);
    }

    function _wethPerPotAt(int24 tick) internal view returns (uint256) {
        return TickPrice.quoteAtTick(tick, 1e18, address(pot), address(weth));
    }

    function test_PO01_ConstructorRefusesWhatItCannotPrice() public {
        PotPriceOracle.Config memory c = _config();
        c.factory = IUniswapV3FactoryLike(address(0));
        vm.expectRevert(PotPriceOracle.ZeroAddress.selector);
        this.deploy(c);
        c = _config();
        c.ethUsd = IChainlinkFeed(address(0));
        vm.expectRevert(PotPriceOracle.ZeroAddress.selector);
        this.deploy(c);
        c = _config();
        c.weth = address(pot);
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.fee = 2500; // not a tier the factory has
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.maxFeedAge = 0;
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.checkpointSpacing = 0;
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        // A sequencer feed without a grace period would let the first block after a restart price everything.
        c = _config();
        c.sequencer = IChainlinkFeed(address(new MockChainlinkFeed(0, 0)));
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        // The arithmetic is per whole token of 18 decimals; a 6-decimal "POT" is refused rather than mispriced.
        c = _config();
        c.pot = address(new MockERC20("Six", "SIX", 6));
        vm.expectRevert(PotPriceOracle.InvalidConfig.selector);
        this.deploy(c);
        assertEq(oracle.ETH_USD_DECIMALS(), 8, "the feed's decimals are read, not assumed");
    }

    function test_PO02_BeforeThePoolExistsThereIsNoPrice() public {
        vm.expectRevert(PotPriceOracle.PoolNotCreated.selector);
        oracle.twap(1800);
        vm.expectRevert(PotPriceOracle.PoolNotCreated.selector);
        oracle.price(1800);
        vm.expectRevert(PotPriceOracle.PoolNotCreated.selector);
        oracle.poke();
        _createPool(3600);
        assertTrue(oracle.poke(), "the first poke after the pool exists records");
        assertEq(oracle.pool(), address(pool), "and resolves the pool for good");
    }

    function test_PO03_AWindowThePoolCoversIsReadFromThePoolExactly() public {
        _createPool(2 hours);
        vm.warp(block.timestamp + 30 minutes);
        _move(potTick + 1000);
        vm.warp(block.timestamp + 30 minutes);
        (int24 mean, uint128 liquidity, uint32 observed) = oracle.twap(1 hours);
        assertEq(observed, 1 hours, "exactly the window asked for");
        assertEq(mean, potTick + 500, "half an hour at each tick");
        assertApproxEqRel(liquidity, 5e21, 1e9);
        assertEq(oracle.checkpointCount(), 0, "no checkpoint was needed");
    }

    function test_PO04_ALongerWindowIsReadFromCheckpointsAndSaysHowLongItCovered() public {
        _createPool(10 minutes);
        // Nothing recorded yet, and the pool keeps ten minutes: a two-hour window has no answer, and says why.
        vm.expectRevert(abi.encodeWithSelector(PotPriceOracle.ObservationTooShort.selector, uint32(0), uint32(2 hours)));
        oracle.twap(2 hours);
        oracle.poke();
        uint256 start = block.timestamp;
        vm.warp(start + 1 hours);
        _move(potTick + 2000);
        oracle.poke();
        vm.warp(start + 2 hours);
        oracle.poke();
        // At exactly two hours the first checkpoint is exactly old enough.
        (int24 mean,, uint32 observed) = oracle.twap(2 hours);
        assertEq(observed, 2 hours);
        assertEq(mean, potTick + 1000, "an hour at each tick");
        // Half an hour later the latest checkpoint old enough is still the first: the mean covers more, and says so.
        vm.warp(start + 2 hours + 30 minutes);
        (mean,, observed) = oracle.twap(2 hours);
        assertEq(observed, 2 hours + 30 minutes, "at least the window, and exactly how much more");
        assertEq(mean, potTick + 1200, "1h at the first tick, 1.5h at the second");
        // A window longer than anything recorded is refused with the longest one available.
        vm.expectRevert(
            abi.encodeWithSelector(
                PotPriceOracle.ObservationTooShort.selector, uint32(2 hours + 30 minutes), uint32(3 hours)
            )
        );
        oracle.twap(3 hours);
    }

    function test_PO05_CheckpointsAreSpacedAndAnyoneCanWriteThem() public {
        _createPool(0);
        vm.prank(address(0xBEEF));
        assertTrue(oracle.poke());
        vm.warp(block.timestamp + SPACING - 1);
        assertFalse(oracle.poke(), "inside the spacing nothing is written");
        assertEq(oracle.checkpointCount(), 1);
        vm.warp(block.timestamp + 1);
        assertTrue(oracle.poke());
        assertEq(oracle.checkpointCount(), 2);
        PotPriceOracle.Checkpoint memory c = oracle.checkpointAt(1);
        assertEq(c.timestamp, block.timestamp);
        assertEq(c.tickCumulative, int56(potTick) * int56(uint56(SPACING)), "the pool's own accumulator, as it stood");
    }

    function test_PO06_AFeedThatCannotBeTrustedIsARefusalNotANumber() public {
        (uint256 unitPerWeth, uint64 at) = oracle.unitPerWeth();
        assertEq(unitPerWeth, 2730.68e6, "8-decimal dollars to 6-decimal settlement atoms");
        assertEq(at, block.timestamp);
        // Stale: older than the configured age.
        ethUsd.set(2730.68e8, block.timestamp - FEED_AGE - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                FeedReader.FeedStale.selector, address(ethUsd), block.timestamp - FEED_AGE - 1, FEED_AGE
            )
        );
        oracle.unitPerWeth();
        // Non-positive.
        ethUsd.set(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(FeedReader.FeedAnswerInvalid.selector, address(ethUsd), int256(0)));
        oracle.unitPerWeth();
        ethUsd.set(-1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(FeedReader.FeedAnswerInvalid.selector, address(ethUsd), int256(-1)));
        oracle.unitPerWeth();
        // Stamped slightly ahead of the chain's clock: as fresh as it gets, not refused.
        ethUsd.set(2730.68e8, block.timestamp + 5);
        (, at) = oracle.unitPerWeth();
        assertEq(at, block.timestamp);
    }

    function test_PO07_TheUnitFeedAndTheSequencerFeedWhenTheyExist() public {
        MockChainlinkFeed unitUsd = new MockChainlinkFeed(8, 1.00005e8);
        MockChainlinkFeed sequencer = new MockChainlinkFeed(0, 0);
        PotPriceOracle.Config memory c = _config();
        c.unitUsd = IChainlinkFeed(address(unitUsd));
        c.sequencer = IChainlinkFeed(address(sequencer));
        c.sequencerGrace = 1 hours;
        vm.warp(block.timestamp + 2 hours);
        ethUsd.set(2730.68e8, block.timestamp);
        unitUsd.set(1.00005e8, block.timestamp - 10 hours);
        sequencer.setStartedAt(block.timestamp - 2 hours);
        PotPriceOracle o = this.deploy(c);
        (uint256 v, uint64 at) = o.unitPerWeth();
        // A dollar of ETH is a little less than a dollar of the unit when the unit trades above a dollar.
        assertEq(v, uint256(2730.68e6) * 1e8 / 1.00005e8);
        assertEq(at, block.timestamp - 10 hours, "the older of the two answers dates the reading");
        // The sequencer down, then back for less than the grace period.
        sequencer.set(1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(FeedReader.SequencerDown.selector, address(sequencer)));
        o.unitPerWeth();
        sequencer.set(0, block.timestamp);
        sequencer.setStartedAt(block.timestamp - 30 minutes);
        vm.expectRevert(
            abi.encodeWithSelector(
                FeedReader.SequencerRecovering.selector, address(sequencer), block.timestamp - 30 minutes, 1 hours
            )
        );
        o.unitPerWeth();
    }

    /// @dev Three edges the first mutation run of the real venues found unpinned (output/real-venues-2026-09-23/):
    /// each was a changed comparison that no test noticed.
    function test_PO12_EveryEdgeIsWhereItSaysItIs() public {
        // A feed answer exactly as old as allowed is current.
        ethUsd.set(2730.68e8, block.timestamp - FEED_AGE);
        (, uint64 at) = oracle.unitPerWeth();
        assertEq(at, block.timestamp - FEED_AGE, "exactly the maximum age is still current");
        ethUsd.set(2730.68e8, block.timestamp);
        // A checkpoint exactly the window old is the one read, not an older one.
        _createPool(10 minutes);
        oracle.poke();
        uint256 start = block.timestamp;
        vm.warp(start + 1 hours);
        oracle.poke();
        vm.warp(start + 2 hours);
        (,, uint32 observed) = oracle.twap(1 hours);
        assertEq(observed, 1 hours, "the checkpoint exactly an hour old, not the one two hours old");
        // Depth is measured at the lower of the current and the mean liquidity: liquidity added in this block to
        // pass a depth check does not deepen the market.
        PotPriceOracle.Reading memory r = oracle.price(1 hours);
        uint256 before = oracle.depthInUnit(r, 200);
        pool.setState(TickPrice.sqrtPriceX96(potTick), potTick, 5e23);
        assertEq(
            oracle.depthInUnit(r, 200), before, "a hundred times the liquidity, added just now, counts for nothing"
        );
    }

    function test_PO13_TheSequencerGraceEndsToTheSecond() public {
        MockChainlinkFeed sequencer = new MockChainlinkFeed(0, 0);
        PotPriceOracle.Config memory c = _config();
        c.sequencer = IChainlinkFeed(address(sequencer));
        c.sequencerGrace = 1 hours;
        vm.warp(block.timestamp + 2 hours);
        ethUsd.set(2730.68e8, block.timestamp);
        PotPriceOracle o = this.deploy(c);
        // Back up for exactly the grace period: still recovering.
        sequencer.setStartedAt(block.timestamp - 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(
                FeedReader.SequencerRecovering.selector, address(sequencer), block.timestamp - 1 hours, 1 hours
            )
        );
        o.unitPerWeth();
        // One second more: trusted.
        sequencer.setStartedAt(block.timestamp - 1 hours - 1);
        (uint256 v,) = o.unitPerWeth();
        assertEq(v, 2730.68e6);
    }

    function test_PO08_AReadingCarriesThePriceAndEverythingItCameFrom() public {
        _createPool(1 hours);
        vm.warp(block.timestamp + 1 hours);
        PotPriceOracle.Reading memory r = oracle.price(30 minutes);
        uint256 wethPerPot = _wethPerPotAt(potTick);
        assertEq(r.wethPerPot, wethPerPot);
        assertApproxEqRel(r.wethPerPot, 1e13, 1e14, "about 1e-5 WETH per POT");
        assertEq(r.unitPerWeth, 2730.68e6);
        assertEq(r.unitPerPot, wethPerPot * 2730.68e6 / 1e18);
        assertApproxEqRel(r.unitPerPot, 27_306, 1e15, "about 0.0273 of the unit per POT");
        assertEq(r.observed, 30 minutes);
        assertEq(r.meanTick, potTick);
        assertEq(r.spotTick, potTick);
        assertEq(r.updatedAt, 1_800_000_000, "the feed's own update time");
    }

    function test_PO09_OneTradeMovesTheSpotAndBarelyTheMean() public {
        _createPool(1 hours);
        vm.warp(block.timestamp + 1 hours);
        // Somebody pushes the price up 20,000 ticks (about 7.4x) for the last twelve seconds.
        uint256 fair = _wethPerPotAt(potTick);
        int24 pushed = address(pot) < address(weth) ? potTick + 20_000 : potTick - 20_000;
        _move(pushed);
        vm.warp(block.timestamp + 12);
        (uint256 spot,) = oracle.spotWethPerPot();
        (uint256 mean,,,) = oracle.wethPerPot(30 minutes);
        assertGt(spot, fair * 7, "the spot moved by the whole push");
        assertApproxEqRel(mean, fair, 0.015e18, "the half-hour mean by about one and a third percent");
    }

    function test_PO11_AnEmptyWindowOrBandIsRefusedAndTheLatestOldEnoughCheckpointIsFound() public {
        _createPool(0);
        vm.expectRevert(PotPriceOracle.InvalidWindow.selector);
        oracle.twap(0);
        PotPriceOracle.Reading memory r;
        vm.expectRevert(PotPriceOracle.InvalidWindow.selector);
        oracle.depthInUnit(r, 0);
        vm.expectRevert(PotPriceOracle.InvalidWindow.selector);
        oracle.depthInUnit(r, 10_001);
        // Nine hourly checkpoints; the pool keeps nothing of its own, so every window is read from them.
        uint256 start = block.timestamp;
        for (uint256 i = 0; i < 9; i++) {
            oracle.poke();
            vm.warp(block.timestamp + 1 hours);
        }
        // Now start + 9h. A window of 2.5h needs the last checkpoint at or before start + 6.5h: the one at 6h.
        (,, uint32 observed) = oracle.twap(2 hours + 30 minutes);
        assertEq(observed, 3 hours, "measured from the 6h checkpoint, found by bisection from either side");
        (,, observed) = oracle.twap(8 hours + 59 minutes);
        assertEq(observed, 9 hours, "the first checkpoint");
        (,, observed) = oracle.twap(1);
        assertEq(observed, 1 hours, "the last checkpoint");
        assertEq(oracle.checkpointAt(0).timestamp, start);
    }

    function testFuzz_PO10_TheMeanIsTheTimeWeightedTick(int16 a, int16 b, uint16 first, uint16 second) public {
        uint32 t1 = uint32(bound(first, 1, 10_000));
        uint32 t2 = uint32(bound(second, 1, 10_000));
        _createPool(t1 + t2);
        _move(int24(a));
        vm.warp(block.timestamp + t1);
        _move(int24(b));
        vm.warp(block.timestamp + t2);
        (int24 mean,, uint32 observed) = oracle.twap(t1 + t2);
        assertEq(observed, t1 + t2);
        int256 sum = int256(a) * int256(uint256(t1)) + int256(b) * int256(uint256(t2));
        int256 w = int256(uint256(t1 + t2));
        int256 expected = sum / w;
        if (sum < 0 && sum % w != 0) expected--;
        assertEq(int256(mean), expected);
    }
}
