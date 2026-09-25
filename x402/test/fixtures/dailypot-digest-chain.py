#!/usr/bin/env python3
"""Independent generator for the DailypotRounds ticket-set digest chain vector.

digest_0 = 0x00..00
digest_i = keccak256(abi.encode(bytes32 digest_{i-1}, address buyer, uint256 first, uint256 count))

The Forge test replays the same purchases and compares every intermediate digest. No third-party
keccak library is installed on the build machine, so Keccak-f[1600] is implemented here and checked
against the well-known digest of the empty string before any vector is written.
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
ROT = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
]
MASK = (1 << 64) - 1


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
            lane = int.from_bytes(block[8 * i:8 * i + 8], "little")
            lanes[i % 5][i // 5] ^= lane
        lanes = keccak_f(lanes)
    out = bytearray()
    for i in range(4):
        out += lanes[i % 5][i // 5].to_bytes(8, "little")
    return bytes(out)


def word(value):
    return int(value).to_bytes(32, "big")


def address_word(hex_address):
    return bytes.fromhex(hex_address[2:]).rjust(32, b"\x00")


def main():
    empty = keccak256(b"").hex()
    assert empty == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", empty
    alice = "0x00000000000000000000000000000000000a11ce"
    bob = "0x0000000000000000000000000000000000000b0b"
    purchases = [(alice, 2), (bob, 3), (alice, 1)]
    digest = bytes(32)
    total = 0
    rows = []
    for buyer, count in purchases:
        first = total + 1
        digest = keccak256(digest + address_word(buyer) + word(first) + word(count))
        total += count
        rows.append({"buyer": buyer, "first": str(first), "count": str(count), "last": str(total), "digest": "0x" + digest.hex()})
    vector = {
        "schemaVersion": 1,
        "encoding": "keccak256(abi.encode(bytes32 prev, address buyer, uint256 first, uint256 count)); prev starts at 0x00",
        "generator": "test/fixtures/dailypot-digest-chain.py (pure Python Keccak-f[1600], self-checked against keccak256(''))",
        "purchases": rows,
        "finalDigest": rows[-1]["digest"],
        "totalTickets": str(total),
    }
    target = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dailypot-digest-chain.json")
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(vector, handle, indent=2)
        handle.write("\n")
    print(json.dumps(vector, indent=2))


if __name__ == "__main__":
    main()
