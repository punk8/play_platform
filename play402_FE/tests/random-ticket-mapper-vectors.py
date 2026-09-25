#!/usr/bin/env python3
"""Independent reference vectors for the rejection-sampling-v1 ticket mapping.

This generator deliberately does not import or mirror the TypeScript module.
It uses Python's arbitrary-precision integers and a divmod formulation:

    space = 2 ** W
    limit = N * (space // N)          # largest multiple of N not above space
    mapped iff r < limit, ticket = r - N * (r // N) + 1

Run from this directory to regenerate the JSON fixture:

    python3 random-ticket-mapper-vectors.py > random-ticket-mapper-vectors.json
"""
import hashlib
import json


def derived(label, bits):
    """Reproducible pseudo-random integer below 2**bits from chained SHA-256."""
    material = b""
    counter = 0
    while len(material) * 8 < bits:
        material += hashlib.sha256(f"{label}:{counter}".encode()).digest()
        counter += 1
    return int.from_bytes(material, "big") >> (len(material) * 8 - bits)


def expect(width, total, value):
    space = 2 ** width
    if not 0 <= value < space:
        raise ValueError("vector value outside its declared width")
    if total > space:
        return {"error": "RANDOM_WIDTH_BELOW_TICKET_COUNT"}
    limit = total * (space // total)
    if value < limit:
        quotient = value // total
        return {"outcome": "mapped", "acceptanceLimit": str(limit),
                "ticketNumber": str(value - total * quotient + 1)}
    return {"outcome": "unmappable", "acceptanceLimit": str(limit), "ticketNumber": None}


def main():
    cases = []

    def add(width, total, value):
        cases.append({
            "id": f"V{len(cases) + 1:02d}",
            "input": {"randomWidthBits": width, "randomValue": str(value), "totalTickets": str(total)},
            "expected": expect(width, total, value),
        })

    def limit_of(width, total):
        space = 2 ** width
        return total * (space // total)

    for value in (0, 1):
        add(1, 1, value)
        add(1, 2, value)
    for value in (0, 2, 3, 14, 15):
        add(4, 3, value)
    for value in (0, 255):
        add(8, 1, value)
    for value in (0, 99, 100, 199, 200, 255):
        add(8, 100, value)
    for value in (0, 254, 255):
        add(8, 255, value)
    for value in (0, 255):
        add(8, 256, value)

    n64 = 1000003
    for value in (0, limit_of(64, n64) - 1, limit_of(64, n64), 2 ** 64 - 1, derived("play402-r33-w64", 64)):
        add(64, n64, value)

    n_round = 18315
    for value in (0, n_round - 1, n_round, limit_of(256, n_round) - 1, limit_of(256, n_round),
                  2 ** 256 - 1, derived("play402-r33-w256-a", 256)):
        add(256, n_round, value)

    n_big = 2 ** 64 + 13
    for value in (derived("play402-r33-w256-b", 256), limit_of(256, n_big) - 1,
                  limit_of(256, n_big), 2 ** 256 - 1):
        add(256, n_big, value)

    for value in (0, 2 ** 256 - 1):
        add(256, 2 ** 256, value)

    n_half = 2 ** 255 + 1
    for value in (2 ** 255, 2 ** 255 + 1, 2 ** 256 - 1):
        add(256, n_half, value)

    for value in (2 ** 4096 - 2, 2 ** 4096 - 1):
        add(4096, 3, value)
    add(4096, 10 ** 18 + 9, derived("play402-r33-w4096", 4096))

    add(1, 3, 0)
    add(8, 257, 5)
    add(256, 2 ** 256 + 1, 0)

    print(json.dumps({
        "schemaVersion": 1,
        "algorithm": "rejection-sampling-v1",
        "generator": "Independent Python 3 reference using a divmod formulation; not derived from the TypeScript module.",
        "cases": cases,
    }, indent=2))


if __name__ == "__main__":
    main()
