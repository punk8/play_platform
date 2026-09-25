#!/usr/bin/env python3
"""Independent vectors for drand evmnet round/time arithmetic and target-round planning.

Written from the chain info alone (genesis 1727521075, period 3). Does not import or mirror the
Solidity library or the TypeScript planner; both are checked against this file.
"""
import json, pathlib
GENESIS = 1727521075; PERIOD = 3
def round_at(t): return 0 if t < GENESIS else (t - GENESIS) // PERIOD + 1
def time_of(r): return GENESIS + (r - 1) * PERIOD
real_rounds = [1, 2, 1000, 20567059, 20567109, 20567149, 20567158]
times = [0, GENESIS - 1, GENESIS, GENESIS + 1, GENESIS + 2, GENESIS + 3, GENESIS + 4, 1789222574] + [time_of(r) for r in real_rounds] + [time_of(r) + 2 for r in real_rounds]
cases = {
  "schemaVersion": 1, "beaconId": "evmnet", "genesisTime": GENESIS, "period": PERIOD,
  "generator": "Independent Python 3 reference written from the chain info; does not import or mirror the Solidity or TypeScript modules.",
  "roundAt": [{"timestamp": t, "round": round_at(t)} for t in sorted(set(times))],
  "timeOf": [{"round": r, "timestamp": time_of(r)} for r in real_rounds + [3, 100]],
  "plan": [],
}
for ts, margin in [(GENESIS, 1), (GENESIS, 20), (time_of(1000) - 60, 20), (time_of(1000) - 61, 20), (time_of(1000) - 59, 20), (1789222574, 20), (1789222574, 1200), (time_of(20567158), 20)]:
    cur = round_at(ts); target = cur + margin
    cases["plan"].append({"freezeTimestamp": ts, "marginRounds": margin, "currentRound": cur, "targetRound": target, "targetTime": time_of(target)})
out = pathlib.Path(__file__).with_name("drand-round-vectors.json")
out.write_text(json.dumps(cases, indent=1) + "\n"); print(f"wrote {out.name}: {len(cases['roundAt'])} roundAt, {len(cases['timeOf'])} timeOf, {len(cases['plan'])} plan")
