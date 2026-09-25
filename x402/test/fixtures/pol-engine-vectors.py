#!/usr/bin/env python3
"""Independent generator for the Proof of Liquidity reward engine vectors (pol-engine-v1 and pol-engine-v2).

Everything here is reimplemented from the contract text (P3-POL-REWARD-CONTRACT.md sections 3 and 5, and the
v2 addendum): integer arithmetic, canonical JSON, abi.encode of static words, double-hashed leaves, commutative
Merkle nodes with the odd node promoted, CREATE address derivation for the distributor, and v2's split of every
allocation into tranches (floor per tranche, the last tranche takes the rounding, a zero part is not written).
It shares no code with the TypeScript engine. Keccak-f[1600] is implemented locally and checked against
keccak256('') before use.

Run:  python3 test/fixtures/pol-engine-vectors.py   (writes pol-engine-vectors.json next to this file)
"""
import json
import os

RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]
ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
MASK = (1 << 64) - 1
BPS = 10000
BUCKET_INDEX = {"App": 0, "Stake": 1, "Launch": 2, "LaunchApp": 3}
ENGINE_VERSION = "pol-engine-v2"
ENGINE_VERSIONS = ("pol-engine-v1", "pol-engine-v2")
DESIGN_VERSION = "playpot-technical-plan-v0.4-20260917"


def rol(value, shift):
    shift %= 64
    return ((value << shift) | (value >> (64 - shift))) & MASK if shift else value


def keccak_f(lanes):
    for rc in RC:
        c = [lanes[x][0] ^ lanes[x][1] ^ lanes[x][2] ^ lanes[x][3] ^ lanes[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ rol(c[(x + 1) % 5], 1) for x in range(5)]
        lanes = [[lanes[x][y] ^ d[x] for y in range(5)] for x in range(5)]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = rol(lanes[x][y], ROT[x][y])
        lanes = [[b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
        lanes[0][0] ^= rc
    return lanes


def keccak256(data):
    rate = 136
    padded = bytearray(data)
    padded.append(0x01)
    while len(padded) % rate:
        padded.append(0x00)
    padded[-1] |= 0x80
    lanes = [[0] * 5 for _ in range(5)]
    for offset in range(0, len(padded), rate):
        block = padded[offset:offset + rate]
        for i in range(rate // 8):
            lanes[i % 5][i // 5] ^= int.from_bytes(block[8 * i:8 * i + 8], "little")
        lanes = keccak_f(lanes)
    out = bytearray()
    for i in range(4):
        out += lanes[i % 5][i // 5].to_bytes(8, "little")
    return bytes(out)


def word(value):
    return int(value).to_bytes(32, "big")


def address_word(hex_address):
    return bytes.fromhex(hex_address[2:]).rjust(32, b"\x00")


def hexed(raw):
    return "0x" + raw.hex()


def create_address(deployer, nonce):
    """EIP-161 CREATE address: keccak256(rlp([deployer, nonce]))[12:], nonce in 0..127."""
    assert 0 <= nonce <= 127
    nonce_enc = b"\x80" if nonce == 0 else bytes([nonce])
    payload = b"\x94" + bytes.fromhex(deployer[2:]) + nonce_enc
    return "0x" + keccak256(bytes([0xC0 + len(payload)]) + payload)[12:].hex()


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def leaf_hash(chain_id, distributor, root_id, allocation_id, beneficiary, house_id, asset, raw_amount, tranche_id):
    encoded = (word(chain_id) + address_word(distributor) + word(root_id) + word(allocation_id) + address_word(beneficiary)
               + word(house_id) + address_word(asset) + word(raw_amount) + word(tranche_id))
    return keccak256(keccak256(encoded))


def pair_hash(a, b):
    return keccak256(a + b) if a <= b else keccak256(b + a)


def merkle(leaves):
    """Returns (root, proofs by original index). Leaves sorted ascending; odd node promoted."""
    if not leaves:
        return bytes(32), []
    order = sorted(range(len(leaves)), key=lambda i: leaves[i])
    level = [leaves[i] for i in order]
    positions = {original: rank for rank, original in enumerate(order)}
    proofs = [[] for _ in leaves]
    tracking = {i: positions[i] for i in range(len(leaves))}
    while len(level) > 1:
        next_level = []
        for j in range(0, len(level), 2):
            if j + 1 < len(level):
                next_level.append(pair_hash(level[j], level[j + 1]))
            else:
                next_level.append(level[j])
        for original, pos in list(tracking.items()):
            sibling = pos ^ 1
            if sibling < len(level):
                proofs[original].append(level[sibling])
            tracking[original] = pos // 2
        level = next_level
    return level[0], proofs


def floor_div(a, b):
    assert b > 0
    return a // b


def tranche_parts(amount, tranches_bps):
    """v2: one part per tranche, floor(amount * bps / 10000), the last tranche taking what the floors left."""
    parts = []
    placed = 0
    for tranche_id, bps in enumerate(tranches_bps):
        part = amount - placed if tranche_id == len(tranches_bps) - 1 else floor_div(amount * bps, BPS)
        placed += part
        parts.append((tranche_id, part))
    assert placed == amount
    return [(tranche_id, part) for tranche_id, part in parts if part > 0]


def run_engine(snapshot):
    """The reference computation, straight from contract section 5."""
    version = snapshot["engineVersion"]
    assert version in ENGINE_VERSIONS
    if version == "pol-engine-v1":
        assert "tranchesBps" not in snapshot
        tranches_bps = [BPS]
    else:
        tranches_bps = snapshot["tranchesBps"]
        assert tranches_bps and all(isinstance(b, int) and b > 0 for b in tranches_bps) and sum(tranches_bps) == BPS
    units = snapshot["units"]
    pot_unit, stable_unit, price_scale = int(units["potUnit"]), int(units["stablecoinUnit"]), int(units["priceScale"])
    price = snapshot["price"]
    budget = snapshot["budget"]
    to_block = snapshot["blockRange"]["toBlock"]
    chain_id = snapshot["chainId"]
    distributor = snapshot["distributor"]
    asset = snapshot["asset"]
    snapshot_hash = hexed(keccak256(canonical_json(snapshot).encode("utf-8")))
    base = {
        "engineVersion": version, "designVersion": DESIGN_VERSION, "chainId": chain_id, "epochId": snapshot["epochId"],
        "blockRange": dict(snapshot["blockRange"]), "snapshotHash": snapshot_hash,
        "calculationVersion": hexed(keccak256(version.encode())),
        "rightsVersion": hexed(keccak256(snapshot["rightsVersion"].encode())),
        "eligibilityVersion": hexed(keccak256(snapshot["eligibilityVersion"].encode())),
    }

    def paused(reason):
        return dict(base, status="paused", pauseReason=reason, contributionAtoms=str(sum_contributions(snapshot)),
                    effectivePriceScaled=None, marketTermAtoms="0", navTermAtoms="0", eAppAtoms="0", bindingTerm="paused",
                    weights=[], protocols=[], retainedAtoms="0", launchUnusedAtoms=budget["launchAppBudgetAtoms"], roots=[], proposals=[])

    market = int(price["marketReferencePriceScaled"]) if price["marketReferencePriceScaled"] is not None else 0
    nav = int(price["navScaled"]) if price["navScaled"] is not None else 0
    if market == 0:
        return paused("market-price-unavailable")
    if to_block - price["marketBlock"] > price["maxAgeBlocks"]:
        return paused("market-price-stale")
    if nav == 0:
        return paused("nav-unavailable")
    if to_block - price["navBlock"] > price["maxAgeBlocks"]:
        return paused("nav-stale")

    protocols = sorted(snapshot["protocols"], key=lambda p: p["protocolId"])
    contributions = {p["protocolId"]: sum(int(c["amountAtoms"]) for c in p["contributions"]) for p in protocols}
    total_c = sum(contributions.values())
    effective = max(market, nav)
    app_budget = int(budget["appBudgetAtoms"])
    market_term = floor_div(total_c * budget["marketCapBps"] * price_scale * pot_unit, BPS * stable_unit * effective)
    nav_term = floor_div(total_c * budget["navCapBps"] * price_scale * pot_unit, BPS * stable_unit * nav)
    e_app = min(app_budget, market_term, nav_term)
    binding = "budget" if e_app == app_budget else ("nav" if e_app == nav_term else "market")

    weights = []
    for p in protocols:
        c_i = contributions[p["protocolId"]]
        history = [int(h["contributionAtoms"]) for h in p["history"]]
        mean = floor_div(sum(history), len(history)) if history else c_i
        w = floor_div(8000 * c_i + 2000 * mean, BPS)
        weights.append({"protocolId": p["protocolId"], "contributionAtoms": str(c_i), "historyMeanAtoms": str(mean), "weightAtoms": str(w)})
    sum_w = sum(int(w["weightAtoms"]) for w in weights)

    rewards = {}
    raw = {}
    single_cap = floor_div(e_app * budget["singleDappCapBps"], BPS)
    for w in weights:
        pid = w["protocolId"]
        raw[pid] = floor_div(e_app * int(w["weightAtoms"]), sum_w) if sum_w > 0 else 0
        rewards[pid] = min(raw[pid], single_cap)
    affiliated = [p["protocolId"] for p in protocols if p["affiliated"]]
    group = sum(rewards[pid] for pid in affiliated)
    group_cap = floor_div(e_app * budget["affiliatedCapBps"], BPS)
    if group > group_cap:
        for pid in affiliated:
            rewards[pid] = floor_div(rewards[pid] * group_cap, group)
    retained = e_app - sum(rewards.values())
    launch_budget = int(budget["launchAppBudgetAtoms"])
    launch_target = budget["launchAppProtocolId"]
    launch_fill = min(retained, launch_budget) if launch_target is not None else 0
    launch_unused = launch_budget - launch_fill

    roots = []
    proposals = []
    next_root_id = snapshot["nextRootId"]
    protocol_rows = []
    for p in protocols:
        pid = p["protocolId"]
        fill = launch_fill if pid == launch_target else 0
        protocol_rows.append({"protocolId": pid, "rawShareAtoms": str(raw[pid]), "effectiveCapBps": budget["affiliatedCapBps"] if p["affiliated"] else budget["singleDappCapBps"],
                              "cappedRewardAtoms": str(rewards[pid]), "launchFillAtoms": str(fill)})
        merged = {}
        for round_entry in p["participation"]:
            seen = set()
            for entry in round_entry["entries"]:
                assert entry["wallet"] not in seen, "duplicate wallet within a round"
                seen.add(entry["wallet"])
                merged[entry["wallet"]] = merged.get(entry["wallet"], 0) + int(entry["eligibleAtoms"])
        sum_e = sum(merged.values())
        for bucket, amount in (("App", rewards[pid]), ("LaunchApp", fill)):
            if amount == 0:
                continue
            user_pool = floor_div(amount * p["userShareBps"], BPS)
            operator_share = floor_div(amount * (BPS - p["userShareBps"]), BPS)
            split_dust = amount - user_pool - operator_share
            leaves = []
            allocated = 0
            if sum_e > 0:
                for wallet in sorted(merged):
                    share = floor_div(user_pool * merged[wallet], sum_e)
                    if share > 0:
                        leaves.append({"beneficiary": wallet, "role": "user", "rawAmountAtoms": share})
                        allocated += share
            user_dust = user_pool - allocated
            if operator_share > 0:
                leaves.append({"beneficiary": p["operator"], "role": "operator", "rawAmountAtoms": operator_share})
            allocations = sorted(leaves, key=lambda leaf: (leaf["beneficiary"], 0 if leaf["role"] == "user" else 1))
            # The allocation id is the position in that order; every tranche of it is a leaf under the same id.
            leaves = []
            for allocation_id, allocation in enumerate(allocations):
                for tranche_id, part in tranche_parts(allocation["rawAmountAtoms"], tranches_bps):
                    leaves.append({"beneficiary": allocation["beneficiary"], "role": allocation["role"], "rawAmountAtoms": part,
                                   "allocationId": allocation_id, "trancheId": tranche_id})
            # An empty leaf set consumes no root id and is never proposed; the amount is dust.
            root_id = next_root_id if leaves else 0
            if leaves:
                next_root_id += 1
            hashes = []
            for index, leaf in enumerate(leaves):
                leaf["houseId"] = 0
                leaf["asset"] = asset
                h = leaf_hash(chain_id, distributor, root_id, leaf["allocationId"], leaf["beneficiary"], 0, asset, leaf["rawAmountAtoms"], leaf["trancheId"])
                leaf["leafHash"] = hexed(h)
                hashes.append(h)
            root_hash, proofs = merkle(hashes)
            for index, leaf in enumerate(leaves):
                leaf["proof"] = [hexed(x) for x in proofs[index]]
                leaf["rawAmountAtoms"] = str(leaf["rawAmountAtoms"])
            total = sum(int(leaf["rawAmountAtoms"]) for leaf in leaves)
            asset_totals_hash = hexed(keccak256(address_word(asset) + word(total)))
            roots.append({
                "rootId": root_id, "protocolId": pid, "bucket": bucket, "bucketIndex": BUCKET_INDEX[bucket], "amountAtoms": str(amount),
                "userPoolAtoms": str(user_pool), "operatorShareAtoms": str(operator_share), "splitDustAtoms": str(split_dust),
                "userDustAtoms": str(user_dust), "dustAtoms": str(split_dust + user_dust), "totalAtoms": str(total), "leafCount": len(leaves),
                "merkleRoot": hexed(root_hash), "assetTotalsHash": asset_totals_hash, "leaves": leaves,
            })
            if not leaves:
                continue
            proposals.append({
                "rootId": root_id, "epochId": snapshot["epochId"], "protocolId": pid, "bucket": BUCKET_INDEX[bucket], "total": str(total),
                "leafCount": len(leaves), "merkleRoot": hexed(root_hash), "snapshotHash": snapshot_hash,
                "calculationVersion": base["calculationVersion"], "rightsVersion": base["rightsVersion"],
                "eligibilityVersion": base["eligibilityVersion"], "scheduleId": snapshot["scheduleId"],
                "expectedLedgerVersion": snapshot["ledgerVersion"],
            })
    return dict(base, status="computed", pauseReason=None, contributionAtoms=str(total_c), effectivePriceScaled=str(effective),
                marketTermAtoms=str(market_term), navTermAtoms=str(nav_term), eAppAtoms=str(e_app), bindingTerm=binding, weights=weights,
                protocols=protocol_rows, retainedAtoms=str(retained), launchUnusedAtoms=str(launch_unused), roots=roots, proposals=proposals)


def sum_contributions(snapshot):
    return sum(int(c["amountAtoms"]) for p in snapshot["protocols"] for c in p["contributions"])


DEPLOYER = "0x000000000000000000000000000000000000d3b1"
DEPLOYER_NONCE = 5
MANAGER = create_address(DEPLOYER, DEPLOYER_NONCE)
DISTRIBUTOR = create_address(MANAGER, 1)
POT = "0x0000000000000000000000000000000000000907"
OPERATOR = "0x00000000000000000000000000000000000d0be1"
ALICE = "0x00000000000000000000000000000000000a11ce"
BOB = "0x0000000000000000000000000000000000000b0b"
CAROL = "0x000000000000000000000000000000000000ca01"
DAVE = "0x000000000000000000000000000000000000da3e"
PARTNER_OPERATOR = "0x0000000000000000000000000000000000000942"
CHAIN_ID = 46630
UNITS = {"potUnit": "1000000000000000000", "stablecoinUnit": "1000000", "priceScale": "1000000"}
TX1 = "0x" + "11" * 32
TX2 = "0x" + "22" * 32
TX3 = "0x" + "33" * 32


def snapshot(epoch_id, next_root_id, price, budget, protocols, from_block=1000, to_block=2000, ledger_version=7, tranches_bps=None, schedule_id=1):
    """A v1 snapshot, or with `tranches_bps` a v2 one: v2 is v1 plus exactly that field."""
    data = {
        "engineVersion": "pol-engine-v1" if tranches_bps is None else "pol-engine-v2", "designVersion": DESIGN_VERSION,
        "chainId": CHAIN_ID, "epochId": epoch_id,
        "blockRange": {"fromBlock": from_block, "toBlock": to_block}, "distributor": DISTRIBUTOR, "asset": POT,
        "nextRootId": next_root_id, "ledgerVersion": ledger_version, "scheduleId": schedule_id,
        "rightsVersion": "dailypot-user-rules-v1", "eligibilityVersion": "pol-eligibility-v1",
        "units": dict(UNITS), "price": price, "budget": budget, "protocols": protocols,
    }
    if tranches_bps is not None:
        data["tranchesBps"] = list(tranches_bps)
    return data


def dailypot(contributions, history, participation, operator=OPERATOR):
    return {"protocolId": 1, "label": "dailypot", "affiliated": True, "userShareBps": 7000, "operator": operator,
            "contributions": contributions, "history": history, "participation": participation}


def price(market, market_block, nav, nav_block, max_age=100):
    return {"marketReferencePriceScaled": market, "marketBlock": market_block, "navScaled": nav, "navBlock": nav_block, "maxAgeBlocks": max_age}


def budget(app, launch, target=1):
    return {"appBudgetAtoms": app, "launchAppBudgetAtoms": launch, "launchAppProtocolId": target, "marketCapBps": 5000,
            "navCapBps": 2500, "singleDappCapBps": 2500, "affiliatedCapBps": 2000}


def main():
    assert keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    pot = 10 ** 18
    vectors = []

    # V1: Dailypot, epoch 1, market-bound E_app, launch fill, exact user split (no dust), two roots.
    v1 = snapshot(1, 1, price("10000", 1990, "4000", 1995), budget(str(1000 * pot), str(200 * pot)), [dailypot(
        [{"txHash": TX1, "amountAtoms": "9000000"}, {"txHash": TX2, "amountAtoms": "6000000"}], [],
        [{"roundId": 1, "entries": [{"wallet": ALICE, "eligibleAtoms": "40000000"}, {"wallet": BOB, "eligibleAtoms": "30000000"}]},
         {"roundId": 2, "entries": [{"wallet": CAROL, "eligibleAtoms": "10000000"}, {"wallet": ALICE, "eligibleAtoms": "20000000"}]}])])
    vectors.append({"id": "V1", "title": "Dailypot epoch 1: market term binds, 20% affiliated cap, launch fill 200 POT, exact split", "input": v1})

    # V2: same epoch after the launch deadline (no launch budget), with three epochs of history: one root.
    v2 = snapshot(4, 9, price("10000", 1990, "4000", 1995), budget(str(1000 * pot), "0"), [dailypot(
        [{"txHash": TX1, "amountAtoms": "15000000"}],
        [{"epochId": 1, "contributionAtoms": "12000000"}, {"epochId": 2, "contributionAtoms": "18000000"}, {"epochId": 3, "contributionAtoms": "21000001"}],
        [{"roundId": 91, "entries": [{"wallet": ALICE, "eligibleAtoms": "60000000"}, {"wallet": BOB, "eligibleAtoms": "40000000"}]}])])
    vectors.append({"id": "V2", "title": "Dailypot epoch 4 after the launch deadline: history mean, one App root", "input": v2})

    # V3: stale market price -> paused, nothing proposed.
    v3 = snapshot(2, 3, price("10000", 1800, "4000", 1995), budget(str(1000 * pot), str(200 * pot)), [dailypot(
        [{"txHash": TX1, "amountAtoms": "15000000"}], [], [{"roundId": 5, "entries": [{"wallet": ALICE, "eligibleAtoms": "1000000"}]}])])
    vectors.append({"id": "V3", "title": "Stale market price: paused, no division, no roots", "input": v3})

    # V4: two dApps, budget-bound, both caps bind, launch fill to Dailypot, dust on the partner split.
    partner = {"protocolId": 2, "label": "partner-dapp", "affiliated": False, "userShareBps": 5000, "operator": PARTNER_OPERATOR,
               "contributions": [{"txHash": TX3, "amountAtoms": "400000000"}], "history": [{"epochId": 4, "contributionAtoms": "100000000"}],
               "participation": [{"roundId": 7, "entries": [{"wallet": DAVE, "eligibleAtoms": "1"}, {"wallet": CAROL, "eligibleAtoms": "2"}]}]}
    v4 = snapshot(5, 11, price("10000", 1999, "4000", 1999), budget(str(1000 * pot), str(100 * pot)), [partner, dailypot(
        [{"txHash": TX1, "amountAtoms": "600000000"}],
        [{"epochId": 2, "contributionAtoms": "500000000"}, {"epochId": 3, "contributionAtoms": "700000000"}, {"epochId": 4, "contributionAtoms": "600000000"}],
        [{"roundId": 120, "entries": [{"wallet": BOB, "eligibleAtoms": "250000000"}, {"wallet": ALICE, "eligibleAtoms": "750000000"}]}])])
    vectors.append({"id": "V4", "title": "Two dApps, budget binds, single and affiliated caps bind, three roots with dust", "input": v4})

    # V5: tiny contribution, split dust of one atom, a zero-share wallet with no leaf, operator equal to a user.
    v5 = snapshot(3, 5, price("10007", 2000, "4000", 2000), budget(str(1000 * pot), "0"), [dailypot(
        [{"txHash": TX2, "amountAtoms": "100"}], [{"epochId": 2, "contributionAtoms": "7"}],
        [{"roundId": 30, "entries": [{"wallet": ALICE, "eligibleAtoms": "1000000000000000"}, {"wallet": BOB, "eligibleAtoms": "1"}]}], operator=ALICE)])
    vectors.append({"id": "V5", "title": "Dust: split remainder, zero-share wallet without a leaf, operator equal to a user", "input": v5})

    # V6: zero contribution -> computed, no roots.
    v6 = snapshot(6, 20, price("10000", 2000, "4000", 2000), budget(str(1000 * pot), str(50 * pot)), [dailypot([], [], [])])
    vectors.append({"id": "V6", "title": "Zero contribution: computed, E_app zero, no roots", "input": v6})

    # V7: nav binds and the budget tie rule: budget == nav term -> budget.
    v7 = snapshot(7, 21, price("4000", 2000, "8000", 2000), budget("468750000000000000000", "0"), [dailypot(
        [{"txHash": TX1, "amountAtoms": "15000000"}], [], [{"roundId": 1, "entries": [{"wallet": ALICE, "eligibleAtoms": "5"}]}])])
    vectors.append({"id": "V7", "title": "p = max(market, b) = b; budget equals the nav term, tie resolved to budget", "input": v7})

    # V8: a budget of 7 atoms -> reward 1 atom -> user pool 0, operator 0: one atom of dust, no leaf, no proposal.
    v8 = snapshot(8, 30, price("10000", 2000, "4000", 2000), budget("7", "0"), [dailypot(
        [{"txHash": TX1, "amountAtoms": "15000000"}], [], [{"roundId": 200, "entries": [{"wallet": ALICE, "eligibleAtoms": "1"}]}])])
    vectors.append({"id": "V8", "title": "Amount below one share: root reported with rootId 0, all dust, nothing proposed", "input": v8})

    # V9 (v2): V1's epoch with the V0.4 p21 split 50/25/25 on schedule 2. Weights large enough that the shares do
    # not divide by four, so the last tranche takes a rounding atom, and one wallet whose whole share is 3 atoms:
    # its 25% tranche floors to zero and is not written, and the last tranche carries the rest.
    v9 = snapshot(1, 1, price("10000", 1990, "4000", 1995), budget(str(1000 * pot), str(200 * pot)), [dailypot(
        [{"txHash": TX1, "amountAtoms": "9000000"}, {"txHash": TX2, "amountAtoms": "6000000"}], [],
        [{"roundId": 1, "entries": [{"wallet": ALICE, "eligibleAtoms": "20000000000000000000"}, {"wallet": BOB, "eligibleAtoms": "7000000000000000001"},
                                    {"wallet": DAVE, "eligibleAtoms": "1"}]},
         {"roundId": 2, "entries": [{"wallet": CAROL, "eligibleAtoms": "2999999999999999999"}]}])],
        tranches_bps=[5000, 2500, 2500], schedule_id=2)
    vectors.append({"id": "V9", "title": "v2 split 50/25/25: rounding to the last tranche, a zero tranche not written, two roots on schedule 2", "input": v9})

    # V10 (v2): V1 exactly, as a single-tranche v2 snapshot. The leaves and Merkle roots are V1's; only the
    # snapshot hash and the calculation version differ, because they name what was computed.
    v10 = snapshot(1, 1, price("10000", 1990, "4000", 1995), budget(str(1000 * pot), str(200 * pot)), [dailypot(
        [{"txHash": TX1, "amountAtoms": "9000000"}, {"txHash": TX2, "amountAtoms": "6000000"}], [],
        [{"roundId": 1, "entries": [{"wallet": ALICE, "eligibleAtoms": "40000000"}, {"wallet": BOB, "eligibleAtoms": "30000000"}]},
         {"roundId": 2, "entries": [{"wallet": CAROL, "eligibleAtoms": "10000000"}, {"wallet": ALICE, "eligibleAtoms": "20000000"}]}])],
        tranches_bps=[10000])
    vectors.append({"id": "V10", "title": "v2 with one tranche is V1: same leaves and roots, its own snapshot hash and calculation version", "input": v10})

    for vector in vectors:
        vector["expected"] = run_engine(vector["input"])
    v1_roots = [(r["merkleRoot"], r["totalAtoms"]) for r in vectors[0]["expected"]["roots"]]
    assert v1_roots == [(r["merkleRoot"], r["totalAtoms"]) for r in vectors[9]["expected"]["roots"]], "a single tranche is v1"
    document = {
        "schemaVersion": 1,
        "engineVersion": ENGINE_VERSION,
        "generator": "test/fixtures/pol-engine-vectors.py (pure Python; no code shared with the TypeScript engine)",
        "leafEncoding": "keccak256(bytes.concat(keccak256(abi.encode(uint256 chainId, address distributor, uint256 rootId, uint256 allocationId, address beneficiary, uint256 houseId, address asset, uint256 rawAmount, uint256 trancheId))))",
        "nodeEncoding": "keccak256(min(a,b) || max(a,b)); leaf hashes sorted ascending; odd node promoted; single leaf is the root",
        "snapshotHash": "keccak256(utf8(canonical JSON of the input: sorted keys, no whitespace))",
        "addresses": {"deployer": DEPLOYER, "deployerNonce": DEPLOYER_NONCE, "manager": MANAGER, "distributor": DISTRIBUTOR, "asset": POT},
        "chainId": CHAIN_ID,
        "vectors": vectors,
    }
    target = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pol-engine-vectors.json")
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(document, handle, indent=2)
        handle.write("\n")
    for vector in vectors:
        e = vector["expected"]
        print(vector["id"], e["status"], e.get("pauseReason"), "E_app", e["eAppAtoms"], e["bindingTerm"], "roots", [(r["rootId"], r["bucket"], r["totalAtoms"], r["leafCount"], r["dustAtoms"]) for r in e["roots"]])
    print("manager", MANAGER, "distributor", DISTRIBUTOR)


if __name__ == "__main__":
    main()
