"""Reference values for TickPrice (src/platform/lib/TickPrice.sol), from the definition rather than from any venue code.

A V3 tick t prices token0 in token1 at 1.0001^t; the pool keeps sqrt(1.0001^t) in Q64.96. Everything here is computed
with 200-digit decimal arithmetic, so the Solidity result is held to the number itself, not to another implementation
of it. Also prints the twenty factors floor(2^128 / sqrt(1.0001)^(2^i)) the library multiplies by.

Usage: python3 test/fixtures/tick-price-vectors.py > test/fixtures/tick-price-vectors.json
       python3 test/fixtures/tick-price-vectors.py --constants
"""
import json
import random
import sys
from decimal import Decimal, getcontext, ROUND_FLOOR

getcontext().prec = 200
SQRT = (Decimal(10001) / Decimal(10000)).sqrt()
MAX_TICK = 887272
Q96 = Decimal(2) ** 96
ONE = 10 ** 18


def floor(x: Decimal) -> int:
    return int(x.to_integral_value(rounding=ROUND_FLOOR))


def constants():
    return [floor((Decimal(2) ** 128) / (SQRT ** (2 ** i))) for i in range(20)]


def vector(tick: int) -> dict:
    sqrt_price = (SQRT ** tick) * Q96
    price = SQRT ** (2 * tick)  # token1 per token0
    return {
        "tick": tick,
        # The exact square root in Q64.96, as a decimal string rounded down; the library may round up by one.
        "sqrtPriceX96": str(floor(sqrt_price)),
        # 1e18 of token0 in token1, and 1e18 of token1 in token0, rounded down.
        "quote0to1": str(floor(price * ONE)) if price * ONE < Decimal(2) ** 255 else "overflow",
        "quote1to0": str(floor(ONE / price)) if ONE / price < Decimal(2) ** 255 else "overflow",
    }


def ticks():
    fixed = {0, 1, -1, 2, -2, MAX_TICK, -MAX_TICK, MAX_TICK - 1, -(MAX_TICK - 1), 60, -60, 200, -200}
    for i in range(20):
        for t in (2 ** i, 2 ** i - 1, 2 ** i + 1):
            if t <= MAX_TICK:
                fixed.update({t, -t})
    rng = random.Random(20260923)
    randoms = [rng.randint(-MAX_TICK, MAX_TICK) for _ in range(160)]
    # The range a POT/WETH or stock/stable pool actually lives in, sampled more densely.
    realistic = [rng.randint(-400_000, 400_000) for _ in range(160)]
    return sorted(fixed) + randoms + realistic


if __name__ == "__main__":
    if "--constants" in sys.argv:
        for i, c in enumerate(constants()):
            print(i, hex(c))
    else:
        vectors = [vector(t) for t in ticks()]
        print(json.dumps({"count": len(vectors), "vectors": vectors}, indent=1))
