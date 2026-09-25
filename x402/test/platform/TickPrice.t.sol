// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";

/// @dev External entry points, so a revert inside the library can be expected.
contract TickPriceHarness {
    function sqrtPriceX96(int24 tick) external pure returns (uint160) {
        return TickPrice.sqrtPriceX96(tick);
    }

    function quoteAtTick(int24 tick, uint256 amount, address base, address quote) external pure returns (uint256) {
        return TickPrice.quoteAtTick(tick, amount, base, quote);
    }

    function meanTick(int56 delta, uint32 window) external pure returns (int24) {
        return TickPrice.meanTick(delta, window);
    }

    function harmonicMeanLiquidity(uint160 delta, uint32 window) external pure returns (uint128) {
        return TickPrice.harmonicMeanLiquidity(delta, window);
    }
}

/// @dev TickPrice held to values computed from the definition (`test/fixtures/tick-price-vectors.py`), not to any
/// other implementation of it.
contract TickPriceTest is Test {
    TickPriceHarness internal h;
    address internal constant LOW = address(0x1000);
    address internal constant HIGH = address(0x2000);

    function setUp() public {
        h = new TickPriceHarness();
    }

    function _vectors() internal view returns (string memory json, uint256 count) {
        json = vm.readFile("./test/fixtures/tick-price-vectors.json");
        count = vm.parseJsonUint(json, ".count");
    }

    function _within(uint256 got, uint256 want, uint256 relative) internal pure returns (bool) {
        uint256 diff = got > want ? got - want : want - got;
        return diff <= 1 + want / relative;
    }

    function test_TP01_TheSquareRootIsTheDefinitionToOnePartIn1e19() public view {
        (string memory json, uint256 count) = _vectors();
        for (uint256 i = 0; i < count; i++) {
            string memory at = string.concat(".vectors[", vm.toString(i), "]");
            int24 tick = int24(vm.parseJsonInt(json, string.concat(at, ".tick")));
            uint256 exactFloor = vm.parseUint(vm.parseJsonString(json, string.concat(at, ".sqrtPriceX96")));
            uint256 got = h.sqrtPriceX96(tick);
            // One unit of Q96 for the final rounding, plus what twenty truncated products can leave: measured at under
            // three parts in 1e20 over the whole vector set, and bounded here at one part in 1e19.
            assertTrue(_within(got, exactFloor, 1e19), string.concat("tick ", vm.toString(tick)));
        }
    }

    /// @dev The square root rounds up, as Uniswap's own TickMath does, so a price this library computes for a tick is
    /// the price the pool holds at it: exactly the published extremes and the published values either side of zero.
    function test_TP08_ThePricesAreUniswapsOwnToTheLastUnit() public view {
        assertEq(h.sqrtPriceX96(-887_272), 4_295_128_739, "MIN_SQRT_RATIO");
        assertEq(
            h.sqrtPriceX96(887_272), 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342, "MAX_SQRT_RATIO"
        );
        assertEq(h.sqrtPriceX96(0), 79_228_162_514_264_337_593_543_950_336, "2^96 at tick 0");
        assertEq(h.sqrtPriceX96(1), 79_232_123_823_359_799_118_286_999_568);
        assertEq(h.sqrtPriceX96(-1), 79_224_201_403_219_477_170_569_942_574);
    }

    function test_TP02_AQuoteIsThePriceTimesTheAmountInBothDirections() public view {
        (string memory json, uint256 count) = _vectors();
        for (uint256 i = 0; i < count; i++) {
            string memory at = string.concat(".vectors[", vm.toString(i), "]");
            int24 tick = int24(vm.parseJsonInt(json, string.concat(at, ".tick")));
            // Where real pools live the error is below one part in 1e19; at the far ends of the tick range the Q96
            // square root itself only carries about nine significant digits, and the bound says so.
            uint256 relative = tick >= -400_000 && tick <= 400_000 ? 1e19 : 1e9;
            string memory a = vm.parseJsonString(json, string.concat(at, ".quote0to1"));
            string memory b = vm.parseJsonString(json, string.concat(at, ".quote1to0"));
            if (keccak256(bytes(a)) != keccak256("overflow")) {
                uint256 got = h.quoteAtTick(tick, 1e18, LOW, HIGH);
                assertTrue(_within(got, vm.parseUint(a), relative), string.concat("0to1 at tick ", vm.toString(tick)));
            }
            if (keccak256(bytes(b)) != keccak256("overflow")) {
                uint256 got = h.quoteAtTick(tick, 1e18, HIGH, LOW);
                assertTrue(_within(got, vm.parseUint(b), relative), string.concat("1to0 at tick ", vm.toString(tick)));
            }
        }
    }

    function test_TP03_ATickOutsideTheVenueRangeIsRefused() public {
        vm.expectRevert(abi.encodeWithSelector(TickPrice.TickOutOfRange.selector, int24(887273)));
        h.sqrtPriceX96(887273);
        vm.expectRevert(abi.encodeWithSelector(TickPrice.TickOutOfRange.selector, int24(-887273)));
        h.sqrtPriceX96(-887273);
        // The ends themselves are prices.
        assertGt(h.sqrtPriceX96(887272), h.sqrtPriceX96(887271));
        assertLt(h.sqrtPriceX96(-887272), h.sqrtPriceX96(-887271));
    }

    function test_TP04_TheMeanTickRoundsTowardNegativeInfinity() public {
        assertEq(h.meanTick(7, 2), 3);
        assertEq(h.meanTick(-7, 2), -4, "a negative window mean is floored, not truncated");
        assertEq(h.meanTick(-8, 2), -4);
        assertEq(h.meanTick(0, 600), 0);
        assertEq(h.meanTick(-600 * 887272, 600), -887272);
        vm.expectRevert(TickPrice.EmptyWindow.selector);
        h.meanTick(1, 0);
    }

    function test_TP05_HarmonicMeanLiquidityIsExactForAConstantPool() public {
        // A pool holding L for the whole window grows the accumulator by window * 2^128 / L.
        uint128 l = 5e21;
        uint32 window = 1800;
        uint160 delta = uint160((uint256(window) << 128) / l);
        uint128 got = h.harmonicMeanLiquidity(delta, window);
        assertApproxEqRel(got, l, 1e6);
        // An empty pool: the venue counts liquidity 1, so the mean is about 1 and fails any floor.
        assertEq(h.harmonicMeanLiquidity(uint160(uint256(window) << 128), window), 1);
        vm.expectRevert(TickPrice.EmptyWindow.selector);
        h.harmonicMeanLiquidity(1, 0);
        // An accumulator that did not move over a nonzero window cannot come from a real pool; read as the maximum
        // rather than a division by zero.
        assertEq(h.harmonicMeanLiquidity(0, window), type(uint128).max);
    }

    function testFuzz_TP06_ThePriceRisesWithTheTick(int24 tick) public view {
        tick = int24(bound(tick, -887272, 887271));
        assertGt(h.sqrtPriceX96(tick + 1), h.sqrtPriceX96(tick));
    }

    function testFuzz_TP07_OneWayAndTheOtherAreReciprocals(int24 tick) public view {
        tick = int24(bound(tick, -400_000, 400_000));
        // 1e18 of token0 at tick t, and 1e18 of token1 at tick -t, are the same number.
        uint256 a = h.quoteAtTick(tick, 1e18, LOW, HIGH);
        uint256 b = h.quoteAtTick(-tick, 1e18, HIGH, LOW);
        assertApproxEqRel(a, b, 1e3, "equal to within one part in 1e15");
    }
}
