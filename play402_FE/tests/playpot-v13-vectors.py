#!/usr/bin/env python3
"""Independent reference vectors for the PlayPot v1.3 (2026-09-09) calculators.

Computed from the rule document alone with Python arbitrary-precision integers.
This generator does not import, execute or mirror the TypeScript modules; it is a
second implementation written from the same written rules so the two can disagree.

Rules used, by page of `PlayPot_奖励与PLAY发放开发规则_v1.3 (20260909updata).pdf`:
  p.6  D0 = floor(B * 32 / 945); k = floor((roundId - 1) / 15); D_r = floor(D0 / 2**k)
  p.7  Q_raw = floor(A * b * V * T / (S * 10000 * p)); Q = min(D_r, Q_raw)
       R_i = floor(Q * a_i / A); A == 0 -> everything zero, no division
  p.10 jackpot/community/channel = floor(G * bp / 10000); protocol absorbs the remainder
"""

import json

RULES_VERSION = "playpot-v1.3-20260909"

TOTAL_SUPPLY = 4_020_000          # p.5
COMMUNITY_POOL = 1_929_600        # 48% of total
GENESIS_BUDGET = 578_880          # 30% of the community pool
LATER_SEASONS = 1_350_720         # 70% of the community pool

PLAY_DECIMALS = 18
STABLE_DECIMALS = 6
T = 10 ** PLAY_DECIMALS           # PLAY unit
S = 10 ** STABLE_DECIMALS         # stablecoin unit
V = 10 ** 18                      # price scale
B_ATOMS = GENESIS_BUDGET * T

# P0 = 100000 / 4020000 = 5 / 201 exactly. Scaled by V and truncated, as a chain would.
P0_SCALED = (5 * V) // 201
BP_9_PERCENT = 900                # r = 9%, the document's recommendation (an input, not a default)


def round_cap(budget_atoms: int, genesis_round_id: int) -> int:
    d0 = (budget_atoms * 32) // 945
    k = (genesis_round_id - 1) // 15
    return d0 // (2 ** k)


def allocate(entries, cap_atoms, bp, price_scaled):
    """entries: list of (walletId, eligible_atoms). Returns the full allocation record."""
    a_total = sum(e[1] for e in entries)
    if a_total == 0:
        return {
            "totalEligibleAtoms": 0, "rawQuantityAtoms": 0, "allocatedQuantityAtoms": 0,
            "capApplied": False, "committedQuantityAtoms": 0, "unallocatedRemainderAtoms": 0,
            "allocations": [{"walletId": w, "eligibleAtoms": 0, "rewardAtoms": 0} for w, _ in entries],
        }
    q_raw = (a_total * bp * V * T) // (S * 10000 * price_scaled)
    q = min(cap_atoms, q_raw)
    allocations = [{"walletId": w, "eligibleAtoms": a, "rewardAtoms": (q * a) // a_total}
                   for w, a in entries]
    committed = sum(x["rewardAtoms"] for x in allocations)
    return {
        "totalEligibleAtoms": a_total, "rawQuantityAtoms": q_raw, "allocatedQuantityAtoms": q,
        "capApplied": q_raw > cap_atoms, "committedQuantityAtoms": committed,
        "unallocatedRemainderAtoms": q - committed, "allocations": allocations,
    }


def split_cash(participation: int, sponsorship: int):
    jackpot_base = (participation * 6500) // 10000
    community = (participation * 1500) // 10000
    channel = (participation * 500) // 10000
    protocol = participation - jackpot_base - community - channel
    return {
        "participationAtoms": participation, "sponsorshipAtoms": sponsorship,
        "jackpotBaseAtoms": jackpot_base, "jackpotTotalAtoms": jackpot_base + sponsorship,
        "communityAtoms": community, "channelAtoms": channel, "protocolAtoms": protocol,
    }


def u(x):
    """U amount -> stablecoin atoms."""
    return x * S


def stringify(node):
    if isinstance(node, bool):
        return node
    if isinstance(node, int):
        return str(node)
    if isinstance(node, list):
        return [stringify(x) for x in node]
    if isinstance(node, dict):
        return {k: (v if k in ("walletId", "note", "id", "capApplied") else stringify(v))
                for k, v in node.items()}
    return node


cases = []


def reward_case(cid, note, entries, round_id, bp=BP_9_PERCENT, price=P0_SCALED, budget=B_ATOMS):
    cap = round_cap(budget, round_id)
    result = allocate(entries, cap, bp, price)
    cases.append({
        "id": cid, "kind": "reward", "note": note,
        "input": {
            "entries": [{"walletId": w, "eligibleAtoms": a} for w, a in entries],
            "genesisRoundId": round_id, "seasonBudgetAtoms": budget,
            "rewardBasisPoints": bp, "priceScaled": price, "priceScale": V,
            "stablecoinUnit": S, "playUnit": T,
        },
        "expected": {"roundCapAtoms": cap, **result},
    })


# ---- E01-E14 from p.18 ----------------------------------------------------
reward_case("E01", "P0, 1 U, 9%, first tier", [("w1", u(1))], 1)
reward_case("E02", "P0, 100 U, 9%", [("w1", u(100))], 1)
reward_case("E03", "20 wallets x 100 U, P0, first tier",
            [(f"w{i}", u(100)) for i in range(1, 21)], 1)
reward_case("E04", "price doubles to 2*P0, 100 U", [("w1", u(100))], 1, price=P0_SCALED * 2)
reward_case("E05a", "same total, 4 wallets x 500 U",
            [(f"w{i}", u(500)) for i in range(1, 5)], 1)
reward_case("E05b", "same total, 1 wallet x 2000 U", [("w1", u(2000))], 1)
reward_case("E06", "single wallet 10000 U at price 0.01 U, first tier",
            [("w1", u(10000))], 1, price=(1 * V) // 100)
reward_case("E07a", "round 15, 100 U, P0", [("w1", u(100))], 15)
reward_case("E07b", "round 16, 100 U, P0", [("w1", u(100))], 16)
reward_case("E08", "rounds 76-90, 50 wallets x 100 U, P0",
            [(f"w{i}", u(100)) for i in range(1, 51)], 76)
reward_case("E09", "empty round, zero eligible input", [], 1)
reward_case("E10", "whole round at or above D_r: 3 wallets x 3000 U",
            [(f"w{i}", u(3000)) for i in range(1, 4)], 1)
reward_case("E14a", "same wallet tops up 6 U then 4 U, pre-merged to 10 U",
            [("w1", u(10))], 1)

# E11: 90 rounds of a single 1 U participant
e11_total = 0
for rid in range(1, 91):
    e11_total += allocate([("w1", u(1))], round_cap(B_ATOMS, rid), BP_9_PERCENT, P0_SCALED)["committedQuantityAtoms"]
cases.append({
    "id": "E11", "kind": "season", "note": "90 rounds, one wallet pays 1 U each round",
    "input": {"seasonBudgetAtoms": B_ATOMS, "rounds": 90, "perRoundAtoms": u(1),
              "rewardBasisPoints": BP_9_PERCENT, "priceScaled": P0_SCALED, "priceScale": V,
              "stablecoinUnit": S, "playUnit": T},
    "expected": {"userTotalAtoms": e11_total, "fdnAvailableAtoms": B_ATOMS - e11_total},
})

# E12: initial LP pairing
cases.append({
    "id": "E12", "kind": "lp", "note": "initial LP with 10000 U on one side, equal value",
    "input": {"stableSideAtoms": u(10000), "priceScaled": P0_SCALED, "priceScale": V,
              "stablecoinUnit": S, "playUnit": T},
    "expected": {"pairedPlayAtoms": (u(10000) * V * T) // (S * P0_SCALED)},
})

# ---- halving table, p.6 ---------------------------------------------------
tiers = []
cap_sum = 0
for k in range(6):
    rid = k * 15 + 1
    cap = round_cap(B_ATOMS, rid)
    cap_sum += cap * 15
    tiers.append({"firstRoundId": rid, "lastRoundId": rid + 14, "capAtoms": cap,
                  "fifteenRoundTotalAtoms": cap * 15})
cases.append({
    "id": "H01", "kind": "halving", "note": "genesis halving table and its 30-atom shortfall",
    "input": {"seasonBudgetAtoms": B_ATOMS},
    "expected": {"tiers": tiers, "ninetyRoundTotalAtoms": cap_sum,
                 "budgetShortfallAtoms": B_ATOMS - cap_sum},
})

# ---- cap-hit thresholds (derived; p.9 states only the first and last) -----
thresholds = []
for k in range(6):
    rid = k * 15 + 1
    cap = round_cap(B_ATOMS, rid)
    # smallest A with floor(A*bp*V*T / (S*10000*p)) >= cap
    lo, hi = 0, 10 ** 30
    while lo < hi:
        mid = (lo + hi) // 2
        if (mid * BP_9_PERCENT * V * T) // (S * 10000 * P0_SCALED) >= cap:
            hi = mid
        else:
            lo = mid + 1
    thresholds.append({"firstRoundId": rid, "capAtoms": cap, "thresholdAtoms": lo})
cases.append({
    "id": "H02", "kind": "threshold", "note": "smallest round volume that reaches each tier cap",
    "input": {"seasonBudgetAtoms": B_ATOMS, "rewardBasisPoints": BP_9_PERCENT,
              "priceScaled": P0_SCALED, "priceScale": V, "stablecoinUnit": S, "playUnit": T},
    "expected": {"tiers": thresholds},
})

# ---- cash split, p.10 -----------------------------------------------------
for cid, g, sp, note in [
    ("C01", u(1000), 0, "document example: 1000 U"),
    ("C02", 0, 0, "empty round"),
    ("C03", 0, u(500), "empty round with sponsorship"),
    ("C04", u(1000), u(250), "sponsorship rides on top of the jackpot"),
    ("C05", 1, 0, "one atom: every share truncates to zero except protocol"),
    ("C06", 3, 0, "three atoms"),
    ("C07", 7, 0, "seven atoms"),
    ("C08", 9_007_199_254_740_993 * S, 0, "amount beyond 2**53"),
    ("C09", u(1), 0, "one U"),
]:
    cases.append({"id": cid, "kind": "cash", "note": note,
                  "input": {"participationAtoms": g, "sponsorshipAtoms": sp},
                  "expected": split_cash(g, sp)})

doc = {
    "schemaVersion": 1,
    "rulesVersion": RULES_VERSION,
    "generator": "Independent Python 3 reference written from the v1.3 rule document; "
                 "does not import or mirror the TypeScript modules.",
    "constants": stringify({
        "totalSupply": TOTAL_SUPPLY, "communityPool": COMMUNITY_POOL,
        "genesisBudget": GENESIS_BUDGET, "laterSeasons": LATER_SEASONS,
        "playDecimals": PLAY_DECIMALS, "stableDecimals": STABLE_DECIMALS,
        "priceScale": V, "p0Scaled": P0_SCALED,
    }),
    "cases": [stringify(c) for c in cases],
}

if __name__ == "__main__":
    import pathlib
    out = pathlib.Path(__file__).with_name("playpot-v13-vectors.json")
    out.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {out.name}: {len(cases)} cases")
