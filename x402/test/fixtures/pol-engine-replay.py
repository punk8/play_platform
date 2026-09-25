#!/usr/bin/env python3
"""Third-party replay of one epoch: recompute the roots from a canonical snapshot with the independent Python
engine of pol-engine-vectors.py (no code shared with the TypeScript engine).

Usage: python3 test/fixtures/pol-engine-replay.py <snapshot.json>
Prints the snapshot hash, E_app and every root (id, bucket, total, leaf count, Merkle root) as JSON.
"""
import importlib.util
import json
import os
import sys


def main():
    if len(sys.argv) != 2:
        print("Usage: pol-engine-replay.py <snapshot.json>", file=sys.stderr)
        sys.exit(2)
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("pol_engine_vectors", os.path.join(here, "pol-engine-vectors.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with open(sys.argv[1], encoding="utf-8") as handle:
        snapshot = json.load(handle)
    result = module.run_engine(snapshot)
    print(json.dumps({
        "engineVersion": result["engineVersion"],
        "snapshotHash": result["snapshotHash"],
        "status": result["status"],
        "pauseReason": result["pauseReason"],
        "eAppAtoms": result["eAppAtoms"],
        "bindingTerm": result["bindingTerm"],
        "roots": [
            {"rootId": r["rootId"], "bucket": r["bucket"], "totalAtoms": r["totalAtoms"], "leafCount": r["leafCount"], "merkleRoot": r["merkleRoot"]}
            for r in result["roots"]
        ],
    }, indent=2))


if __name__ == "__main__":
    main()
