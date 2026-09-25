// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title L2Block: the chain's own block number, on an Arbitrum chain as everywhere else.
/// @notice On an Arbitrum chain — Robinhood Chain is an Arbitrum Orbit chain — the EVM's `block.number` is an
/// approximation of the **parent chain's** block number, not the chain's own. Read on 2026-09-23: testnet 46630
/// answered 11,765,301 while its own head was 123,222,523, and mainnet 4663 answered 26,040,604 at 70,564,511. The
/// number every RPC, explorer, log filter and operator uses is `ArbSys(0x64).arbBlockNumber()`, so anything compared
/// with, or keyed by, a block number that someone off chain supplies has to use that one.
/// @dev Anywhere without the precompile — a local chain, a fork inside a test, any other chain — the call reaches no
/// code and returns nothing, and `block.number` already is the chain's own number.
library L2Block {
    address internal constant ARB_SYS = address(0x64);

    function number() internal view returns (uint256) {
        (bool ok, bytes memory data) = ARB_SYS.staticcall(abi.encodeWithSignature("arbBlockNumber()"));
        if (ok && data.length == 32) return abi.decode(data, (uint256));
        return block.number;
    }
}
