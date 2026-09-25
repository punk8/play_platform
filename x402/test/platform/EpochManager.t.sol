// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";

contract EpochManagerTest is Test {
    uint256 constant T0 = 1_800_000_000;
    uint256 constant LEN = 30 days;
    uint256 constant SEASON = 3;

    EpochManager internal em;

    function setUp() public {
        em = new EpochManager(T0, LEN, SEASON);
    }

    /// @dev External so a reverting constructor is observed as a call revert, not as the test's own revert.
    function deployEpochManager(uint256 t0, uint256 len, uint256 season) external returns (EpochManager) {
        return new EpochManager(t0, len, season);
    }

    // ============ EM01: boundaries ============

    function test_EM01_Boundaries() public {
        assertEq(em.epochAt(T0 - 1), 0, "before T0 there is no epoch");
        assertEq(em.epochAt(T0), 1);
        assertEq(em.epochAt(T0 + LEN - 1), 1);
        assertEq(em.epochAt(T0 + LEN), 2);
        vm.warp(T0 - 1);
        assertEq(em.currentEpoch(), 0);
        vm.warp(T0 + 5 * LEN + 7);
        assertEq(em.currentEpoch(), 6);
    }

    // ============ EM02: start, end and season ============

    function test_EM02_StartEndSeason() public {
        assertEq(em.epochStart(1), T0);
        assertEq(em.epochEnd(1), T0 + LEN);
        assertEq(em.epochStart(4), T0 + 3 * LEN);
        assertEq(em.epochEnd(4), T0 + 4 * LEN);
        assertEq(em.seasonOf(1), 1);
        assertEq(em.seasonOf(3), 1);
        assertEq(em.seasonOf(4), 2);
        assertEq(em.seasonOf(7), 3);
        vm.expectRevert(EpochManager.InvalidEpoch.selector);
        em.epochStart(0);
        vm.expectRevert(EpochManager.InvalidEpoch.selector);
        em.epochEnd(0);
        vm.expectRevert(EpochManager.InvalidEpoch.selector);
        em.seasonOf(0);
    }

    // ============ EM03: constructor guards ============

    function test_EM03_ConstructorGuards() public {
        vm.expectRevert(EpochManager.InvalidConfig.selector);
        this.deployEpochManager(0, LEN, SEASON);
        vm.expectRevert(EpochManager.InvalidConfig.selector);
        this.deployEpochManager(T0, 0, SEASON);
        vm.expectRevert(EpochManager.InvalidConfig.selector);
        this.deployEpochManager(T0, LEN, 0);
        assertEq(em.T0(), T0);
        assertEq(em.EPOCH_LENGTH(), LEN);
        assertEq(em.SEASON_EPOCHS(), SEASON);
    }

    // ============ EM04: round trip ============

    function testFuzz_EM04_RoundTrip(uint64 idRaw) public view {
        uint64 id = uint64(bound(uint256(idRaw), 1, type(uint64).max - 1));
        assertEq(em.epochAt(em.epochStart(id)), id, "start maps to the epoch");
        assertEq(em.epochAt(em.epochEnd(id) - 1), id, "last second still the epoch");
        assertEq(em.epochAt(em.epochEnd(id)), id + 1, "end belongs to the next epoch");
        assertEq(em.seasonOf(id), uint64((uint256(id) - 1) / SEASON + 1));
    }
}
