"""Independent vectors for the full NAV (K5-3).

Written from P3-NAV-FULL-CONTRACT's identity rather than from the TypeScript, so the two agree because the
rule is the same, not because one was copied from the other:

    gross - excluded - haircut - concentration = externalAssets - liabilities = netAssets

Run:  python3 play402_FE/tests/nav-full-vectors.py > play402_FE/tests/nav-full-vectors.json
"""
import json
from collections import OrderedDict

SCALE = 10 ** 18
BPS = 10_000
POT = "0x1111111111111111111111111111111111111111"
PLAY = "0x2222222222222222222222222222222222222222"


def value(amount, price, decimals):
    return (amount * price) // (10 ** decimals)


def effective(h):
    return h["amount"] if h["priceIncludesMultiplier"] else (h["amount"] * h["multiplierScaled"]) // SCALE


def compute(case):
    policy, as_of = case["policy"], case["asOf"]
    gross = excluded_total = haircut_total = counted = 0
    by_underlying = OrderedDict()
    excluded_lines, lines = [], []

    for h in case["holdings"]:
        g = value(effective(h), h["priceScaled"], h["decimals"])
        gross += g
        observed = as_of - h["observedSince"]
        if observed < policy["minObservationSeconds"]:
            excluded_total += g
            excluded_lines.append({"symbol": h["symbol"], "reason": "observation-window", "grossValue": str(g)})
            continue
        if not h["deliverable"]:
            excluded_total += g
            excluded_lines.append({"symbol": h["symbol"], "reason": "undeliverable", "grossValue": str(g)})
            continue
        cut = (g * h["haircutBps"]) // BPS
        haircut_total += cut
        counted += g - cut
        if h["concentrationLimited"]:
            by_underlying[h["underlying"]] = by_underlying.get(h["underlying"], 0) + (g - cut)
        lines.append({
            "symbol": h["symbol"],
            "underlying": h["underlying"],
            "concentrationLimited": h["concentrationLimited"],
            "effectiveAmount": str(effective(h)),
            "multiplierApplied": not h["priceIncludesMultiplier"],
            "grossValue": str(g),
            "haircutValue": str(cut),
            "countedValue": str(g - cut),
        })

    cap = (counted * policy["perUnderlyingBps"]) // BPS
    concentration, concentration_total = [], 0
    for underlying in sorted(by_underlying):
        held = by_underlying[underlying]
        if held <= cap:
            continue
        concentration.append({"underlying": underlying, "held": str(held), "cap": str(cap), "cut": str(held - cap)})
        concentration_total += held - cap

    external = counted - concentration_total
    liabilities = sum(value(l["amount"], l["priceScaled"], l["decimals"]) for l in case["liabilities"])
    net = external - liabilities
    return {
        "grossAssets": str(gross),
        "excludedValue": str(excluded_total),
        "haircutValue": str(haircut_total),
        "concentrationCut": str(concentration_total),
        "externalAssets": str(external),
        "externalLiabilities": str(liabilities),
        "netAssets": str(net),
        "backingPerPot": str((net * SCALE) // case["completeSupply"]),
        "lines": lines,
        "excludedLines": excluded_lines,
        "concentration": concentration,
    }


def holding(symbol, asset, decimals, amount, price, underlying, *, haircut=0, multiplier=SCALE,
            in_price=True, deliverable=True, observed_since=1_000_000, limited=False):
    return {
        "asset": asset, "symbol": symbol, "decimals": decimals, "amount": amount, "priceScaled": price,
        "priceSource": f"source:{symbol}", "priceAt": 1_800_000_000, "observedSince": observed_since,
        "underlying": underlying, "multiplierScaled": multiplier, "priceIncludesMultiplier": in_price,
        "haircutBps": haircut, "deliverable": deliverable, "concentrationLimited": limited,
    }


POLICY = {"minObservationSeconds": 30 * 86400, "perUnderlyingBps": 3_000, "maxHaircutBps": 5_000}
AS_OF = 1_800_000_000
OLD = AS_OF - 90 * 86400   # observed long enough
YOUNG = AS_OF - 10 * 86400  # not observed long enough

CASES = [
    {
        "id": "N01", "note": "cash only, no adjustments at all: the full calculation agrees with the simple one",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [holding("USD", "0x3333333333333333333333333333333333333333", 6, 1_000_000 * 10**6, SCALE, "usd", observed_since=OLD)],
        "liabilities": [],
    },
    {
        "id": "N02", "note": "a haircut comes off the value and is reported on its own line",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [holding("ILQ", "0x4444444444444444444444444444444444444444", 18, 100 * SCALE, 2 * SCALE, "ilq", haircut=2_500, observed_since=OLD)],
        "liabilities": [],
    },
    {
        "id": "N03", "note": "a price too young to use: excluded and named, never silently dropped",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("OLD", "0x3333333333333333333333333333333333333333", 6, 500_000 * 10**6, SCALE, "usd", observed_since=OLD),
            holding("NEW", "0x5555555555555555555555555555555555555555", 18, 1_000 * SCALE, 5 * SCALE, "new", observed_since=YOUNG),
        ],
        "liabilities": [],
    },
    {
        "id": "N04", "note": "an asset that cannot be delivered does not count",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("USD", "0x3333333333333333333333333333333333333333", 6, 500_000 * 10**6, SCALE, "usd", observed_since=OLD),
            holding("FRZ", "0x6666666666666666666666666666666666666666", 18, 400 * SCALE, 3 * SCALE, "frz", deliverable=False, observed_since=OLD),
        ],
        "liabilities": [],
    },
    {
        "id": "N05", "note": "a 2-for-1 split not yet in the price doubles the count; the same split already in the price does not",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("SPL", "0x7777777777777777777777777777777777777777", 18, 100 * SCALE, 10 * SCALE, "spl", multiplier=2 * SCALE, in_price=False, observed_since=OLD),
            holding("INC", "0x8888888888888888888888888888888888888888", 18, 100 * SCALE, 10 * SCALE, "inc", multiplier=2 * SCALE, in_price=True, observed_since=OLD),
        ],
        "liabilities": [],
    },
    {
        "id": "N06", "note": "one instrument in two places shares one limit: 60% of the book in 'big', capped at 30%",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("BIG-A", "0x9999999999999999999999999999999999999999", 18, 300 * SCALE, SCALE, "big", observed_since=OLD, limited=True),
            holding("BIG-B", "0xaaaa111111111111111111111111111111111111", 18, 300 * SCALE, SCALE, "big", observed_since=OLD, limited=True),
            holding("REST", "0xbbbb111111111111111111111111111111111111", 18, 400 * SCALE, SCALE, "rest", observed_since=OLD),
        ],
        "liabilities": [],
    },
    {
        "id": "N07", "note": "the same book as N06 held in one place instead of two: splitting evades nothing",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("BIG", "0x9999999999999999999999999999999999999999", 18, 600 * SCALE, SCALE, "big", observed_since=OLD, limited=True),
            holding("REST", "0xbbbb111111111111111111111111111111111111", 18, 400 * SCALE, SCALE, "rest", observed_since=OLD),
        ],
        "liabilities": [],
    },
    {
        "id": "N08", "note": "two instruments both over the cap: each is cut against the same fixed base",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("A", "0x9999999999999999999999999999999999999999", 18, 400 * SCALE, SCALE, "a", observed_since=OLD, limited=True),
            holding("B", "0xaaaa111111111111111111111111111111111111", 18, 400 * SCALE, SCALE, "b", observed_since=OLD, limited=True),
            holding("C", "0xbbbb111111111111111111111111111111111111", 18, 200 * SCALE, SCALE, "c", observed_since=OLD),
        ],
        "liabilities": [],
    },
    {
        "id": "N09", "note": "a liability is never haircut: it comes off the counted assets in full",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [holding("USD", "0x3333333333333333333333333333333333333333", 6, 1_000_000 * 10**6, SCALE, "usd", haircut=1_000, observed_since=OLD)],
        "liabilities": [{"label": "payable", "asset": "0x3333333333333333333333333333333333333333", "decimals": 6, "amount": 200_000 * 10**6, "priceScaled": SCALE}],
    },
    {
        "id": "N10", "note": "everything at once: a young price, an undeliverable asset, a split, haircuts and a concentration cut",
        "policy": POLICY, "asOf": AS_OF, "completeSupply": 8_000_000 * SCALE,
        "holdings": [
            holding("BIG-A", "0x9999999999999999999999999999999999999999", 18, 300 * SCALE, 2 * SCALE, "big", haircut=500, observed_since=OLD, limited=True),
            holding("BIG-B", "0xaaaa111111111111111111111111111111111111", 18, 200 * SCALE, 2 * SCALE, "big", haircut=1_000, multiplier=3 * SCALE // 2, in_price=False, observed_since=OLD, limited=True),
            holding("USD", "0x3333333333333333333333333333333333333333", 6, 1_000 * 10**6, SCALE, "usd", observed_since=OLD),
            holding("NEW", "0x5555555555555555555555555555555555555555", 18, 50 * SCALE, 4 * SCALE, "new", observed_since=YOUNG),
            holding("FRZ", "0x6666666666666666666666666666666666666666", 18, 20 * SCALE, 9 * SCALE, "frz", deliverable=False, observed_since=OLD),
        ],
        "liabilities": [{"label": "payable", "asset": "0x3333333333333333333333333333333333333333", "decimals": 6, "amount": 200 * 10**6, "priceScaled": SCALE}],
    },
]


def stringify(node):
    if isinstance(node, bool):
        return node
    if isinstance(node, int):
        return str(node)
    if isinstance(node, list):
        return [stringify(x) for x in node]
    if isinstance(node, dict):
        return {k: (v if k in ("decimals", "haircutBps", "priceAt", "observedSince", "asOf", "chainId",
                               "epochId", "fromBlock", "toBlock", "minObservationSeconds",
                               "perUnderlyingBps", "maxHaircutBps") else stringify(v))
                for k, v in node.items()}
    return node


out = {"schemaVersion": 1, "generator": "nav-full-vectors.py", "algorithmVersion": "nav-full-v1",
       "excluded": {"pot": POT, "play": PLAY}, "cases": []}
for case in CASES:
    expected = compute(case)
    payload = {
        "id": case["id"], "note": case["note"],
        "input": stringify({
            "chainId": 46630, "epochId": 7, "fromBlock": 1_000, "toBlock": 2_000, "asOf": case["asOf"],
            "policy": case["policy"], "excluded": {"pot": POT, "play": PLAY},
            "completeSupply": case["completeSupply"], "holdings": case["holdings"],
            "liabilities": case["liabilities"],
        }),
        "expected": expected,
    }
    out["cases"].append(payload)

print(json.dumps(out, indent=2))
