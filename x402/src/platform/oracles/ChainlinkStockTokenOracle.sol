// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {IStockTokenOracle} from "../interfaces/IStockTokenVenue.sol";
import {IUniswapV3FactoryLike, IUniswapV3PoolLike} from "../interfaces/IUniswapV3.sol";
import {TickPrice} from "../lib/TickPrice.sol";

/// @notice The parts of a Robinhood Stock Token (ERC-8056) this reads.
interface IRobinhoodStockToken {
    /// @notice Underlying shares per token, at 1e18. Moves with dividends reinvested and with splits.
    function uiMultiplier() external view returns (uint256);
    /// @notice Set by the issuer while a corporate action is being applied; Chainlink holds the last good price.
    function oraclePaused() external view returns (bool);
}

/// @title ChainlinkStockTokenOracle: the price and status of one Robinhood Stock Token.
/// @notice V0.4 page 23 requires the asset, the pool, the trading status and the corporate-action data to be valid
/// before any new position is opened. For a Robinhood Stock Token they come from three places, read as the issuer and
/// Chainlink document them (docs.robinhood.com/chain/building-with-stock-tokens, docs.chain.link Robinhood tokenized
/// equities, read 2026-09-23):
/// - **The price** is Chainlink's per-token feed, which reports the total return value *per token*: the equity's
///   price times the token's `uiMultiplier`. The multiplier is already in it, so this oracle reports
///   `corporateMultiplier() = (1e18, true)` — nothing left to apply — and the manager's rule against applying it twice
///   holds by construction. The token's own multiplier is still readable, for disclosure, from `tokenMultiplier()`.
/// - **The status**: the feed publishes 24/5 and not at all while the market is closed, and the issuer sets
///   `oraclePaused` while a corporate action is being applied. Either one — a feed silent for longer than
///   `MAX_FEED_AGE`, or the pause — is `halted`: no new risk. Leaving is never gated on this (P3-STRATEGY section 4).
/// - **The pool price** is the Stock/settlement pool's time-weighted mean over `POOL_WINDOW`, or its spot price where
///   the pool keeps less history, for the manager's oracle-versus-pool deviation check.
/// Prices here are settlement-asset units per whole token, at 1e18 (the `SCALE` the strategy manager compares at);
/// `unitAtomsPerToken` gives the same in settlement atoms for a venue that has to trade.
contract ChainlinkStockTokenOracle is IStockTokenOracle {
    uint256 internal constant ONE = 1e18;

    struct Config {
        address token;
        IChainlinkFeed feed;
        /// @notice The settlement asset's dollar price; zero reads one unit as one dollar.
        IChainlinkFeed unitUsd;
        /// @notice The L2 sequencer uptime feed, or zero where none exists (Robinhood Chain, checklist C2).
        IChainlinkFeed sequencer;
        uint256 sequencerGrace;
        IUniswapV3FactoryLike factory;
        address unit;
        uint24 fee;
        /// @notice How long the feed may be silent before the token counts as not trading.
        uint256 maxFeedAge;
        uint32 poolWindow;
    }

    error ZeroAddress();
    error InvalidConfig();
    error PriceUnavailable();

    address public immutable TOKEN;
    IChainlinkFeed public immutable FEED;
    uint8 public immutable FEED_DECIMALS;
    IChainlinkFeed public immutable UNIT_USD;
    uint8 public immutable UNIT_USD_DECIMALS;
    IChainlinkFeed public immutable SEQUENCER;
    uint256 public immutable SEQUENCER_GRACE;
    IUniswapV3FactoryLike public immutable FACTORY;
    address public immutable UNIT;
    uint8 public immutable UNIT_DECIMALS;
    uint24 public immutable FEE;
    uint256 public immutable MAX_FEED_AGE;
    uint32 public immutable POOL_WINDOW;

    constructor(Config memory c) {
        if (
            c.token == address(0) || address(c.feed) == address(0) || address(c.factory) == address(0)
                || c.unit == address(0)
        ) revert ZeroAddress();
        if (c.token == c.unit || c.maxFeedAge == 0 || c.poolWindow == 0) revert InvalidConfig();
        if (address(c.sequencer) != address(0) && c.sequencerGrace == 0) revert InvalidConfig();
        if (c.factory.feeAmountTickSpacing(c.fee) <= 0) revert InvalidConfig();
        if (IERC20Metadata(c.token).decimals() != 18) revert InvalidConfig();
        TOKEN = c.token;
        FEED = c.feed;
        FEED_DECIMALS = c.feed.decimals();
        UNIT_USD = c.unitUsd;
        UNIT_USD_DECIMALS = address(c.unitUsd) == address(0) ? 0 : c.unitUsd.decimals();
        SEQUENCER = c.sequencer;
        SEQUENCER_GRACE = c.sequencerGrace;
        FACTORY = c.factory;
        UNIT = c.unit;
        UNIT_DECIMALS = IERC20Metadata(c.unit).decimals();
        FEE = c.fee;
        MAX_FEED_AGE = c.maxFeedAge;
        POOL_WINDOW = c.poolWindow;
    }

    // ============ IStockTokenOracle ============

    /// @notice The token is a contract and the issuer has not paused its price for a corporate action.
    function assetValid() external view returns (bool) {
        if (TOKEN.code.length == 0) return false;
        return !_oraclePaused();
    }

    /// @notice The pool exists and has liquidity in range.
    function venueValid() external view returns (bool) {
        address p = pool();
        return p != address(0) && IUniswapV3PoolLike(p).liquidity() > 0;
    }

    function price() external view returns (uint256 value, bool valid) {
        uint64 at;
        (value, at) = _latest();
        valid = value != 0 && block.timestamp - at <= MAX_FEED_AGE && _sequencerUp() && !_oraclePaused();
    }

    function poolPrice() external view returns (uint256) {
        address p = pool();
        if (p == address(0)) return 0;
        int24 tick;
        uint32[] memory ago = new uint32[](2);
        ago[0] = POOL_WINDOW;
        try IUniswapV3PoolLike(p).observe(ago) returns (int56[] memory t, uint160[] memory) {
            unchecked {
                tick = TickPrice.meanTick(t[1] - t[0], POOL_WINDOW);
            }
        } catch {
            (, tick,,,,,) = IUniswapV3PoolLike(p).slot0();
        }
        uint256 atoms = TickPrice.quoteAtTick(tick, ONE, TOKEN, UNIT);
        return (atoms * ONE) / 10 ** UNIT_DECIMALS;
    }

    function halted() external view returns (bool) {
        (uint256 value, uint64 at) = _latest();
        return value == 0 || block.timestamp - at > MAX_FEED_AGE || _oraclePaused();
    }

    /// @notice Nothing left to apply: the feed's per-token price already contains the token's multiplier.
    function corporateMultiplier() external pure returns (uint256 multiplier, bool includedInPrice) {
        return (ONE, true);
    }

    // ============ for the venue and for disclosure ============

    /// @notice The token's own multiplier, underlying shares per token at 1e18. For disclosure: the feed already
    /// prices it in.
    function tokenMultiplier() external view returns (uint256) {
        return IRobinhoodStockToken(TOKEN).uiMultiplier();
    }

    /// @notice The last price the feed published, in settlement atoms per whole token, and when; however old. A
    /// valuation of a position held over a weekend uses Friday's close, and says when it was.
    function lastUnitAtomsPerToken() public view returns (uint256 atoms, uint64 updatedAt) {
        uint256 value;
        (value, updatedAt) = _latest();
        if (value == 0) revert PriceUnavailable();
        atoms = (value * 10 ** UNIT_DECIMALS) / ONE;
    }

    /// @notice The price in settlement atoms per whole token, refusing unless it is current and trading.
    function unitAtomsPerToken() external view returns (uint256 atoms) {
        uint64 at;
        (atoms, at) = lastUnitAtomsPerToken();
        if (block.timestamp - at > MAX_FEED_AGE || !_sequencerUp() || _oraclePaused()) revert PriceUnavailable();
    }

    function pool() public view returns (address) {
        return FACTORY.getPool(TOKEN, UNIT, FEE);
    }

    // ============ internals ============

    /// @dev The feed's answer in settlement units per whole token at 1e18, never reverting: zero means none.
    function _latest() internal view returns (uint256 value, uint64 at) {
        try FEED.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || updatedAt == 0) return (0, 0);
            if (updatedAt > block.timestamp) updatedAt = block.timestamp;
            value = _scale(uint256(answer), FEED_DECIMALS);
            at = uint64(updatedAt);
        } catch {
            return (0, 0);
        }
        if (address(UNIT_USD) != address(0)) {
            try UNIT_USD.latestRoundData() returns (uint80, int256 unitAnswer, uint256, uint256 unitAt, uint80) {
                if (unitAnswer <= 0 || unitAt == 0) return (0, 0);
                value = (value * ONE) / _scale(uint256(unitAnswer), UNIT_USD_DECIMALS);
                if (unitAt < at) at = uint64(unitAt);
            } catch {
                return (0, 0);
            }
        }
    }

    function _scale(uint256 answer, uint8 decimals) internal pure returns (uint256) {
        return decimals <= 18 ? answer * 10 ** (18 - decimals) : answer / 10 ** (decimals - 18);
    }

    function _oraclePaused() internal view returns (bool) {
        try IRobinhoodStockToken(TOKEN).oraclePaused() returns (bool paused) {
            return paused;
        } catch {
            // A token without the flag has no issuer pause to honour.
            return false;
        }
    }

    function _sequencerUp() internal view returns (bool) {
        if (address(SEQUENCER) == address(0)) return true;
        try SEQUENCER.latestRoundData() returns (uint80, int256 status, uint256 startedAt, uint256, uint80) {
            return status == 0 && startedAt != 0 && startedAt <= block.timestamp
                && block.timestamp - startedAt > SEQUENCER_GRACE;
        } catch {
            return false;
        }
    }
}
