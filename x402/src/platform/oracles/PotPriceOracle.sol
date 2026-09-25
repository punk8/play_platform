// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {IUniswapV3FactoryLike, IUniswapV3PoolLike} from "../interfaces/IUniswapV3.sol";
import {TickPrice} from "../lib/TickPrice.sol";
import {FeedReader} from "./FeedReader.sol";

/// @title PotPriceOracle: what `$POT` is worth, read from its own market.
/// @notice `$POT` has no outside feed and never will at launch, so its price is the time-weighted mean of the
/// protocol's own POT/WETH pool, times Chainlink's ETH/USD (PLATFORM-CHAIN-CHECKLIST.md section 4). The result is in
/// the platform's accounting unit: atoms of the settlement asset per whole `$POT`, the unit NAV, bonds and buybacks
/// are all measured in.
/// @dev Two sources for the pool's accumulators, one answer:
/// 1. **The pool's own buffer**, for a window it still covers. Exact to the second asked for.
/// 2. **This contract's checkpoints**, for a window longer than the buffer reaches. A busy pool writes one
///    observation per block with a trade and keeps at most 65,535 of them, which on a chain with sub-second blocks
///    can be far less than the thirty days a bond quote needs (V0.4 page 29). Anyone may `poke`, at most once per
///    `CHECKPOINT_SPACING`, to record the accumulators as they stand. A window read from a checkpoint covers **at
///    least** the time asked for and says exactly how long it did cover, so a consumer never gets a shorter
///    observation than it asked for and always knows the length it got.
/// A checkpoint cannot be skewed by trading in the block it is written in: the pool writes its accumulators at the
/// tick from before any trade in a block, so a price pushed in that block counts only from then on, like any other.
/// A price that cannot be formed — no pool, a window nothing covers, a stale or non-positive feed, the sequencer
/// down — is a revert that names the reason, never a number.
contract PotPriceOracle {
    uint256 internal constant ONE = 1e18;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant Q96 = 1 << 96;

    struct Config {
        IUniswapV3FactoryLike factory;
        address pot;
        address weth;
        /// @notice The fee tier of the POT/WETH pool this reads.
        uint24 fee;
        IChainlinkFeed ethUsd;
        /// @notice The accounting unit's own dollar price. Zero reads one unit as one dollar.
        IChainlinkFeed unitUsd;
        /// @notice The L2 sequencer uptime feed. Zero where none exists, as on Robinhood Chain (checklist C2).
        IChainlinkFeed sequencer;
        uint256 sequencerGrace;
        /// @notice The settlement asset's decimals: the result is in its atoms per whole `$POT`.
        uint8 unitDecimals;
        /// @notice How old a feed answer may be. At least the feed's heartbeat (24 hours for ETH/USD on 4663).
        uint256 maxFeedAge;
        /// @notice The least time between two checkpoints.
        uint32 checkpointSpacing;
    }

    struct Checkpoint {
        uint32 timestamp;
        int56 tickCumulative;
        uint160 secondsPerLiquidityX128;
    }

    /// @notice One reading, with every input it was formed from, so a quote or a NAV line can cite it.
    struct Reading {
        /// @notice Settlement-asset atoms per whole `$POT`.
        uint256 unitPerPot;
        /// @notice WETH wei per whole `$POT`: the pool's time-weighted mean.
        uint256 wethPerPot;
        /// @notice Settlement-asset atoms per whole WETH, from Chainlink.
        uint256 unitPerWeth;
        /// @notice The seconds the mean actually covers; never less than the window asked for.
        uint32 observed;
        int24 meanTick;
        int24 spotTick;
        /// @notice The harmonic mean of in-range liquidity over the same window.
        uint128 harmonicLiquidity;
        /// @notice When the oldest feed answer used was written. The pool part is as of this block.
        uint64 updatedAt;
    }

    error ZeroAddress();
    error InvalidConfig();
    error PoolNotCreated();
    error InvalidWindow();
    error ObservationTooShort(uint32 available, uint32 window);

    event PoolResolved(address indexed pool);
    event Checkpointed(uint256 indexed index, uint32 timestamp, int56 tickCumulative, uint160 secondsPerLiquidityX128);

    IUniswapV3FactoryLike public immutable FACTORY;
    address public immutable POT;
    address public immutable WETH;
    uint24 public immutable FEE;
    IChainlinkFeed public immutable ETH_USD;
    uint8 public immutable ETH_USD_DECIMALS;
    IChainlinkFeed public immutable UNIT_USD;
    uint8 public immutable UNIT_USD_DECIMALS;
    IChainlinkFeed public immutable SEQUENCER;
    uint256 public immutable SEQUENCER_GRACE;
    uint8 public immutable UNIT_DECIMALS;
    uint256 public immutable MAX_FEED_AGE;
    uint32 public immutable CHECKPOINT_SPACING;

    /// @dev The pool, once the factory has reported it; resolved by the first `poke` and never changed after.
    address internal _resolvedPool;
    Checkpoint[] internal _checkpoints;

    constructor(Config memory c) {
        if (
            address(c.factory) == address(0) || c.pot == address(0) || c.weth == address(0)
                || address(c.ethUsd) == address(0)
        ) revert ZeroAddress();
        if (c.pot == c.weth || c.maxFeedAge == 0 || c.checkpointSpacing == 0 || c.unitDecimals > 36) {
            revert InvalidConfig();
        }
        if (address(c.sequencer) != address(0) && c.sequencerGrace == 0) revert InvalidConfig();
        if (c.factory.feeAmountTickSpacing(c.fee) <= 0) revert InvalidConfig();
        // The price is quoted per whole token of each; both must use the 1e18 the arithmetic assumes.
        if (IERC20Metadata(c.pot).decimals() != 18 || IERC20Metadata(c.weth).decimals() != 18) revert InvalidConfig();
        FACTORY = c.factory;
        POT = c.pot;
        WETH = c.weth;
        FEE = c.fee;
        ETH_USD = c.ethUsd;
        ETH_USD_DECIMALS = c.ethUsd.decimals();
        UNIT_USD = c.unitUsd;
        UNIT_USD_DECIMALS = address(c.unitUsd) == address(0) ? 0 : c.unitUsd.decimals();
        SEQUENCER = c.sequencer;
        SEQUENCER_GRACE = c.sequencerGrace;
        UNIT_DECIMALS = c.unitDecimals;
        MAX_FEED_AGE = c.maxFeedAge;
        CHECKPOINT_SPACING = c.checkpointSpacing;
    }

    // ============ checkpoints ============

    /// @notice Records the pool's accumulators, at most once per `CHECKPOINT_SPACING`. Anyone may call it; it
    /// reads the pool and nothing else, so there is nothing to gain by calling it and nothing to lose by anyone
    /// calling it. Returns whether it recorded.
    function poke() external returns (bool recorded) {
        IUniswapV3PoolLike p = IUniswapV3PoolLike(_resolve());
        uint256 n = _checkpoints.length;
        if (n > 0 && block.timestamp < uint256(_checkpoints[n - 1].timestamp) + CHECKPOINT_SPACING) return false;
        (int56 tickCumulative, uint160 secondsPerLiquidity) = _current(p);
        _checkpoints.push(Checkpoint(uint32(block.timestamp), tickCumulative, secondsPerLiquidity));
        emit Checkpointed(n, uint32(block.timestamp), tickCumulative, secondsPerLiquidity);
        return true;
    }

    function checkpointCount() external view returns (uint256) {
        return _checkpoints.length;
    }

    function checkpointAt(uint256 index) external view returns (Checkpoint memory) {
        return _checkpoints[index];
    }

    // ============ readings ============

    /// @notice The mean tick and the harmonic mean liquidity over at least `window` seconds, and how long the
    /// mean actually covers.
    function twap(uint32 window) public view returns (int24 meanTick, uint128 harmonicLiquidity, uint32 observed) {
        if (window == 0) revert InvalidWindow();
        IUniswapV3PoolLike p = IUniswapV3PoolLike(pool());
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        try p.observe(ago) returns (int56[] memory t, uint160[] memory s) {
            // The venue's accumulators are modular; so is the difference.
            unchecked {
                return
                    (
                        TickPrice.meanTick(t[1] - t[0], window),
                        TickPrice.harmonicMeanLiquidity(s[1] - s[0], window),
                        window
                    );
            }
        } catch {}
        // The pool's buffer does not reach that far back: measure from the latest checkpoint old enough.
        uint32 nowTs = uint32(block.timestamp);
        (bool found, uint256 i) = window <= nowTs ? _latestAtOrBefore(nowTs - window) : (false, 0);
        if (!found) revert ObservationTooShort(_available(nowTs), window);
        Checkpoint memory c = _checkpoints[i];
        (int56 tickNow, uint160 splNow) = _current(p);
        observed = nowTs - c.timestamp;
        unchecked {
            meanTick = TickPrice.meanTick(tickNow - c.tickCumulative, observed);
            harmonicLiquidity = TickPrice.harmonicMeanLiquidity(splNow - c.secondsPerLiquidityX128, observed);
        }
    }

    /// @notice WETH wei per whole `$POT`, time-weighted over at least `window`.
    function wethPerPot(uint32 window)
        public
        view
        returns (uint256 value, uint32 observed, int24 meanTick, uint128 harmonicLiquidity)
    {
        (meanTick, harmonicLiquidity, observed) = twap(window);
        value = TickPrice.quoteAtTick(meanTick, ONE, POT, WETH);
    }

    /// @notice WETH wei per whole `$POT` at the pool's price right now. For comparing against the mean, never for
    /// pricing anything: the spot price is exactly what one trade can move.
    function spotWethPerPot() public view returns (uint256 value, int24 tick) {
        (, tick,,,,,) = IUniswapV3PoolLike(pool()).slot0();
        value = TickPrice.quoteAtTick(tick, ONE, POT, WETH);
    }

    /// @notice Settlement-asset atoms per whole WETH, from Chainlink; and when the oldest answer used was written.
    function unitPerWeth() public view returns (uint256 value, uint64 updatedAt) {
        FeedReader.requireSequencerUp(SEQUENCER, SEQUENCER_GRACE);
        uint256 ethUsd;
        (ethUsd, updatedAt) = FeedReader.read(ETH_USD, ETH_USD_DECIMALS, MAX_FEED_AGE);
        uint256 unitUsd = ONE;
        if (address(UNIT_USD) != address(0)) {
            uint64 unitAt;
            (unitUsd, unitAt) = FeedReader.read(UNIT_USD, UNIT_USD_DECIMALS, MAX_FEED_AGE);
            if (unitAt < updatedAt) updatedAt = unitAt;
        }
        value = Math.mulDiv(ethUsd, 10 ** UNIT_DECIMALS, unitUsd);
    }

    /// @notice The price of `$POT` in the accounting unit over at least `window`, with every input it came from.
    function price(uint32 window) external view returns (Reading memory r) {
        (r.wethPerPot, r.observed, r.meanTick, r.harmonicLiquidity) = wethPerPot(window);
        (r.unitPerWeth, r.updatedAt) = unitPerWeth();
        r.unitPerPot = Math.mulDiv(r.wethPerPot, r.unitPerWeth, ONE);
        (, r.spotTick,,,,,) = IUniswapV3PoolLike(pool()).slot0();
    }

    /// @notice The POT/WETH pool this reads. Reverts `PoolNotCreated` until the factory has one.
    function pool() public view returns (address p) {
        p = _resolvedPool;
        if (p == address(0)) p = FACTORY.getPool(POT, WETH, FEE);
        if (p == address(0)) revert PoolNotCreated();
    }

    /// @notice The settlement atoms it takes to lift the `$POT` price by `bandBps`, if the liquidity in range
    /// stayed as it is. Measured at the reading's mean price and at the lower of the pool's current and mean
    /// liquidity, so liquidity added in this block to pass a check does not count. An estimate, and named as one:
    /// a band that crosses an initialized tick meets different liquidity on the far side.
    function depthInUnit(Reading memory r, uint16 bandBps) public view returns (uint256) {
        if (bandBps == 0 || bandBps > BPS) revert InvalidWindow();
        uint128 current = IUniswapV3PoolLike(pool()).liquidity();
        uint256 l = current < r.harmonicLiquidity ? current : r.harmonicLiquidity;
        uint256 sqrtP = TickPrice.sqrtPriceX96(r.meanTick);
        // The pool holds virtual WETH of L*sqrtP (WETH is token1) or L/sqrtP (WETH is token0); lifting the price of
        // POT by (1 + band) takes (sqrt(1 + band) - 1) of it either way.
        uint256 virtualWeth = WETH > POT ? Math.mulDiv(l, sqrtP, Q96) : Math.mulDiv(l, Q96, sqrtP);
        uint256 factor = Math.sqrt(((BPS + bandBps) * ONE * ONE) / BPS) - ONE;
        return Math.mulDiv(Math.mulDiv(virtualWeth, factor, ONE), r.unitPerWeth, ONE);
    }

    // ============ internals ============

    function _resolve() internal returns (address p) {
        p = _resolvedPool;
        if (p != address(0)) return p;
        p = pool();
        _resolvedPool = p;
        emit PoolResolved(p);
    }

    function _current(IUniswapV3PoolLike p) internal view returns (int56, uint160) {
        uint32[] memory ago = new uint32[](1);
        (int56[] memory t, uint160[] memory s) = p.observe(ago);
        return (t[0], s[0]);
    }

    /// @dev The last checkpoint written at or before `target`, by bisection over timestamps that only ever rise.
    function _latestAtOrBefore(uint32 target) internal view returns (bool found, uint256 index) {
        uint256 n = _checkpoints.length;
        if (n == 0 || _checkpoints[0].timestamp > target) return (false, 0);
        uint256 lo = 0;
        uint256 hi = n - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (_checkpoints[mid].timestamp <= target) lo = mid;
            else hi = mid - 1;
        }
        return (true, lo);
    }

    function _available(uint32 nowTs) internal view returns (uint32) {
        return _checkpoints.length == 0 ? 0 : nowTs - _checkpoints[0].timestamp;
    }
}
