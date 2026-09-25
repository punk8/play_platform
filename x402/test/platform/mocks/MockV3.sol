// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev A V3 pool for the parts the platform reads: `slot0`, in-range liquidity, the observation accumulators and
/// the buffer length. A test sets the tick and the liquidity; the accumulators grow with time exactly as the venue's
/// do (a second at no liquidity counts as a second at liquidity 1), and `observe` refuses a moment further back than
/// the buffer the test gave it, as the venue refuses one older than its oldest observation. Test-only.
contract MockV3Pool {
    struct Observation {
        uint32 timestamp;
        int56 tickCumulative;
        uint160 secondsPerLiquidityX128;
    }

    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;

    uint160 public sqrtPriceX96;
    int24 public tick;
    uint128 public liquidity;
    uint16 public observationCardinalityNext = 1;
    /// @dev How far back `observe` answers. Zero means only "now".
    uint32 public bufferSeconds;
    bool public initialized;
    /// @dev The observation ring as `slot0` and `observations` show it: its length (zero means exactly as many slots as
    /// were written) and how far the written observations are rotated in it, so a test can show a ring that has
    /// wrapped and one that has grown past what it has written.
    uint16 public ringCardinality;
    uint16 public ringOffset;

    Observation[] internal _history;

    error AlreadyInitialized();
    error NotInitialized();
    error Old();

    constructor(address a, address b, uint24 fee_) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        fee = fee_;
    }

    function initialize(uint160 price, int24 tick_) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        sqrtPriceX96 = price;
        tick = tick_;
        _history.push(Observation(uint32(block.timestamp), 0, 0));
    }

    /// @dev Moves the pool, as a swap would: what has accumulated so far is written at the old tick first.
    function setState(uint160 price, int24 tick_, uint128 liquidity_) external {
        _write();
        sqrtPriceX96 = price;
        tick = tick_;
        liquidity = liquidity_;
    }

    function setBufferSeconds(uint32 seconds_) external {
        bufferSeconds = seconds_;
    }

    function setRing(uint16 cardinality, uint16 offset) external {
        ringCardinality = cardinality;
        ringOffset = offset;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        if (!initialized) revert NotInitialized();
        uint256 card = _ringSize();
        return (sqrtPriceX96, tick, uint16((ringOffset + _history.length - 1) % card), uint16(card), observationCardinalityNext, 0, true);
    }

    /// @dev One slot of the ring: the written observation rotated into it, or an unwritten slot. The venue fills a grown
    /// slot with a placeholder and says its data is not to be used; this mock makes that data useless on purpose (the
    /// latest possible time), so code that reads an unwritten slot's time is caught rather than lucky.
    function observations(uint256 index) external view returns (uint32, int56, uint160, bool) {
        uint256 card = _ringSize();
        uint256 logical = (index + card - (ringOffset % card)) % card;
        if (logical >= _history.length) return (type(uint32).max, 0, 0, false);
        Observation memory o = _history[logical];
        return (o.timestamp, o.tickCumulative, o.secondsPerLiquidityX128, true);
    }

    function _ringSize() internal view returns (uint256) {
        return ringCardinality > _history.length ? ringCardinality : _history.length;
    }

    function increaseObservationCardinalityNext(uint16 next) external {
        if (next > observationCardinalityNext) observationCardinalityNext = next;
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory t, uint160[] memory s) {
        if (!initialized) revert NotInitialized();
        t = new int56[](secondsAgos.length);
        s = new uint160[](secondsAgos.length);
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            if (secondsAgos[i] > bufferSeconds) revert Old();
            (t[i], s[i]) = _at(uint32(block.timestamp) - secondsAgos[i]);
        }
    }

    function _now() internal view returns (Observation memory o) {
        Observation memory last = _history[_history.length - 1];
        uint32 dt = uint32(block.timestamp) - last.timestamp;
        o.timestamp = uint32(block.timestamp);
        o.tickCumulative = last.tickCumulative + int56(tick) * int56(uint56(dt));
        o.secondsPerLiquidityX128 =
            last.secondsPerLiquidityX128 + uint160((uint256(dt) << 128) / (liquidity > 0 ? liquidity : 1));
    }

    function _write() internal {
        if (!initialized) revert NotInitialized();
        Observation memory o = _now();
        if (_history[_history.length - 1].timestamp == o.timestamp) _history[_history.length - 1] = o;
        else _history.push(o);
    }

    /// @dev The accumulators at `when`: the last written observation at or before it, carried forward at the tick and
    /// liquidity that held from then on.
    function _at(uint32 when) internal view returns (int56, uint160) {
        if (when >= _history[_history.length - 1].timestamp) {
            Observation memory n = _now();
            if (when == n.timestamp) return (n.tickCumulative, n.secondsPerLiquidityX128);
            Observation memory l = _history[_history.length - 1];
            uint32 dt = when - l.timestamp;
            return (
                l.tickCumulative + int56(tick) * int56(uint56(dt)),
                l.secondsPerLiquidityX128 + uint160((uint256(dt) << 128) / (liquidity > 0 ? liquidity : 1))
            );
        }
        // Between two written observations: interpolate linearly, as the venue does.
        for (uint256 i = _history.length - 1; i > 0; i--) {
            Observation memory b = _history[i];
            Observation memory a = _history[i - 1];
            if (when >= a.timestamp && when <= b.timestamp) {
                uint32 span = b.timestamp - a.timestamp;
                uint32 into = when - a.timestamp;
                if (span == 0) return (b.tickCumulative, b.secondsPerLiquidityX128);
                return (
                    a.tickCumulative + ((b.tickCumulative - a.tickCumulative) / int56(uint56(span)))
                        * int56(uint56(into)),
                    a.secondsPerLiquidityX128
                        + uint160((uint256(b.secondsPerLiquidityX128 - a.secondsPerLiquidityX128) * into) / span)
                );
            }
        }
        revert Old();
    }
}

/// @dev The factory side: the venue's four standard fee tiers, and pools created on demand. Test-only.
contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;
    mapping(uint24 => int24) public feeAmountTickSpacing;

    constructor() {
        feeAmountTickSpacing[100] = 1;
        feeAmountTickSpacing[500] = 10;
        feeAmountTickSpacing[3000] = 60;
        feeAmountTickSpacing[10000] = 200;
    }

    function createPool(address a, address b, uint24 fee) external returns (address pool) {
        require(getPool[a][b][fee] == address(0), "exists");
        require(feeAmountTickSpacing[fee] != 0, "fee");
        pool = address(new MockV3Pool(a, b, fee));
        getPool[a][b][fee] = pool;
        getPool[b][a][fee] = pool;
    }
}
