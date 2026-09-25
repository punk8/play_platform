// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {L2Block} from "../../src/platform/lib/L2Block.sol";
import {MockArbSys} from "./mocks/MockArbSys.sol";

contract L2BlockHarness {
    function number() external view returns (uint256) {
        return L2Block.number();
    }
}

/// @dev Found on Robinhood testnet 46630 on 2026-09-23: the EVM there reports `block.number` as the parent chain's
/// (11,765,301 while the chain's own head was 123,222,523), and a NAV snapshot of the chain's own blocks was refused
/// every time. `L2Block` reads the chain's own number from ArbSys where it exists and `block.number` where it does not.
contract L2BlockTest is Test {
    L2BlockHarness internal harness = new L2BlockHarness();

    function test_LB01_WithoutArbSysItIsBlockNumber() public {
        vm.roll(4_242);
        assertEq(address(0x64).code.length, 0, "no precompile here");
        assertEq(harness.number(), 4_242);
    }

    function test_LB02_OnAnArbitrumChainItIsTheChainsOwnNumberNotThePARENTs() public {
        vm.roll(11_765_301); // what the EVM reports on testnet 46630: Sepolia's height
        vm.etch(address(0x64), type(MockArbSys).runtimeCode);
        MockArbSys(address(0x64)).set(123_222_523);
        assertEq(harness.number(), 123_222_523, "the chain's own number, the one the RPC and the operator use");
        assertTrue(harness.number() != block.number);
    }

    function test_LB03_AnAnswerThatIsNotOneWordIsNotANumber() public {
        vm.roll(77);
        // Code at 0x64 that returns two words: whatever it is, it is not ArbSys answering arbBlockNumber().
        vm.etch(address(0x64), hex"600160005260026020526040" hex"6000f3");
        assertEq(harness.number(), 77);
        // And code that reverts.
        vm.etch(address(0x64), hex"60006000fd");
        assertEq(harness.number(), 77);
    }
}
