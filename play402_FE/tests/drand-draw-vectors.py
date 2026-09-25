#!/usr/bin/env python3
"""Independent vectors for the beacon -> randomness -> ticket chain.

Written from two rules: drand's randomness is sha256 over the 64-byte signature, and the approved
mapping is rejection sampling at width 256. Uses hashlib and Python integers only; does not import
or mirror the Solidity or TypeScript modules. Reads the real evmnet beacons from the forge fixture.
"""
import hashlib, json, pathlib
FIX = pathlib.Path(__file__).resolve().parents[2] / "x402" / "test" / "fixtures" / "drand-evmnet-beacons.json"
fixture = json.load(open(FIX))
beacons = fixture["beacons"]
W = 256; SPACE = 1 << W
TOTALS = [1, 6, 7, 100, 18315, 1000003, (1 << 255) + 1, (1 << 256) - 1]
cases = []
for b in beacons:
    x, y = int(b["sigX"]), int(b["sigY"])
    sig = x.to_bytes(32, "big") + y.to_bytes(32, "big")
    r_hex = hashlib.sha256(sig).hexdigest(); r = int(r_hex, 16)
    for n in TOTALS:
        limit = SPACE - (SPACE % n)
        mapped = r < limit
        cases.append({"id": f"B{b['round']}-N{n}", "round": b["round"], "sigX": b["sigX"], "sigY": b["sigY"],
                      "randomnessHex": r_hex, "totalTickets": str(n), "acceptanceLimit": str(limit),
                      "outcome": "mapped" if mapped else "unmappable", "ticketNumber": str(r % n + 1) if mapped else None})
doc = {"schemaVersion": 1, "beaconId": "evmnet", "chainHash": fixture["chainHash"], "randomWidthBits": W, "algorithm": "rejection-sampling-v1", "randomness": "sha256(sigX||sigY, 32-byte big-endian each)",
       "generator": "Independent Python 3 reference; does not import or mirror the Solidity or TypeScript modules.", "cases": cases}
out = pathlib.Path(__file__).with_name("drand-draw-vectors.json"); out.write_text(json.dumps(doc, indent=1) + "\n")
print(f"wrote {out.name}: {len(cases)} cases; unmappable: {sum(c['outcome']=='unmappable' for c in cases)}")
