// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev The ordered-pair Merkle tree the platform uses, built in Solidity so a test can produce the proofs a
/// caller needs without a fixture file. It matches the eligibility service byte for byte: pairs are hashed with
/// `keccak256(abi.encode(lo, hi))`, and an odd node is carried up unchanged
/// (`play402_FE/src/adapters/eligibility-service/index.ts`, `merkle`). Test-only.
library MerkleLib {
    error EmptyTree();
    error IndexOutOfRange();

    function pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    /// @dev The root, and the proof of `index`, in one pass up the tree.
    function build(bytes32[] memory leaves, uint256 index)
        internal
        pure
        returns (bytes32 root, bytes32[] memory proof)
    {
        uint256 n = leaves.length;
        if (n == 0) revert EmptyTree();
        if (index >= n) revert IndexOutOfRange();
        bytes32[] memory level = leaves;
        bytes32[] memory buffer = new bytes32[](256);
        uint256 count;
        uint256 cursor = index;
        while (level.length > 1) {
            uint256 len = level.length;
            bytes32[] memory next = new bytes32[]((len + 1) / 2);
            for (uint256 i = 0; i < len; i += 2) {
                next[i / 2] = i + 1 == len ? level[i] : pair(level[i], level[i + 1]);
            }
            // An odd last node has no sibling at this level: it is promoted, and nothing joins the proof.
            bool promoted = cursor == len - 1 && len % 2 == 1;
            if (!promoted) {
                buffer[count++] = level[cursor % 2 == 0 ? cursor + 1 : cursor - 1];
            }
            cursor /= 2;
            level = next;
        }
        root = level[0];
        proof = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            proof[i] = buffer[i];
        }
    }

    function rootOf(bytes32[] memory leaves) internal pure returns (bytes32 root) {
        (root,) = build(leaves, 0);
    }

    /// @dev The check exactly as `GenesisSale._verify` does it.
    function verify(bytes32[] memory proof, bytes32 root, bytes32 leaf) internal pure returns (bool) {
        bytes32 node = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            node = pair(node, proof[i]);
        }
        return node == root;
    }
}
