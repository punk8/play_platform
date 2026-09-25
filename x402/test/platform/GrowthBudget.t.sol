// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {GrantEscrow} from "../../src/platform/GrantEscrow.sol";
import {GrowthBudgetGovernor} from "../../src/platform/GrowthBudgetGovernor.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";
import {SeatController} from "../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../src/platform/SeatPowerController.sol";

/// @dev K3-3 (P3-GROWTH-BUDGET-CONTRACT): the Houses decide which projects the growth budget supports, weighted
/// by a **closed and settled** epoch's seat power; the cap's leftover is retained rather than redistributed; and
/// a grant is paid milestone by milestone against undertakings, not owed like a distribution.
contract GrowthBudgetTest is Test {
    MockERC20 internal pot;
    MockERC20 internal usd;
    EpochManager internal epochs;
    FounderCharter internal charter;
    HouseRegistry internal registry;
    SeatController internal seats;
    SeatPowerController internal power;
    GrowthBudgetGovernor internal governor;
    GrantEscrow internal escrow;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal sale = address(0x5A1E);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201);
    address internal projectA = address(0x9A);
    address internal projectB = address(0x9B);
    address internal projectC = address(0x9C);

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 100_000;
    uint256 internal constant EPOCH = 1 days;
    uint256 internal constant BUDGET = 100_000e6;

    uint256 internal aliceHouse;
    uint256 internal bobHouse;
    uint256 internal carolHouse;
    uint64 internal weightEpoch = 1;
    uint256 internal t0;
    bytes32 internal adminRole;
    bytes32 internal guardianRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        t0 = block.timestamp;
        pot = new MockERC20("Playpot", "POT", 18);
        usd = new MockERC20("Stable", "USD", 6);
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        seats = new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, 1 days, 1 days);
        epochs = new EpochManager(t0, EPOCH, 3);
        power = new SeatPowerController(timelock, seats, epochs);
        vm.startPrank(timelock);
        seats.grantRole(seats.SALE_ROLE(), sale);
        registry.grantRole(registry.REGISTRAR_ROLE(), sale);
        seats.setSeatPowerHook(power);
        vm.stopPrank();
        vm.startPrank(sale);
        aliceHouse = registry.register(alice, true);
        bobHouse = registry.register(bob, true);
        carolHouse = registry.register(carol, true);
        vm.stopPrank();
        pot.mint(address(seats.RESERVE()), 10_000 * K);

        // Three Houses earn seat power through epoch 1: 600, 300 and 100 seats.
        _position(aliceHouse, 600);
        _position(bobHouse, 300);
        _position(carolHouse, 100);
        // Past the end of epoch 1, and every position accrued past it, so the epoch's figures are final.
        vm.warp(epochs.epochEnd(weightEpoch) + 1);
        for (uint256 id = 1; id <= seats.positionCount(); id++) {
            power.poke(id);
        }
        governor = new GrowthBudgetGovernor(timelock, guardian, registry, seats, power);
        escrow = governor.ESCROW();
        adminRole = governor.DEFAULT_ADMIN_ROLE();
        guardianRole = governor.GUARDIAN_ROLE();
        usd.mint(address(escrow), BUDGET);
    }

    function _position(uint256 houseId, uint256 count) internal {
        vm.startPrank(sale);
        seats.reserveSeats(count);
        seats.commitSeats(count);
        uint256 id = seats.createPosition(houseId, count, uint64(block.timestamp));
        vm.stopPrank();
        seats.activate(id);
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deployGovernor(
        address timelock_,
        address guardian_,
        HouseRegistry registry_,
        SeatController seats_,
        SeatPowerController power_
    ) external returns (GrowthBudgetGovernor) {
        return new GrowthBudgetGovernor(timelock_, guardian_, registry_, seats_, power_);
    }

    function deployEscrow(address governor_) external returns (GrantEscrow) {
        return new GrantEscrow(governor_);
    }

    // ============ round input, all draft values ============

    function _project(address recipient, uint256 relatedHouse)
        internal
        pure
        returns (GrowthBudgetGovernor.ProjectInput memory item)
    {
        uint16[] memory milestones = new uint16[](3);
        milestones[0] = 3_333;
        milestones[1] = 3_333;
        milestones[2] = 3_334;
        uint256[] memory related = new uint256[](relatedHouse == 0 ? 0 : 1);
        if (relatedHouse != 0) related[0] = relatedHouse;
        item =
            GrowthBudgetGovernor.ProjectInput({recipient: recipient, milestoneBps: milestones, relatedHouses: related});
    }

    function _input() internal view returns (GrowthBudgetGovernor.RoundInput memory input) {
        GrowthBudgetGovernor.ProjectInput[] memory projects = new GrowthBudgetGovernor.ProjectInput[](3);
        projects[0] = _project(projectA, 0);
        projects[1] = _project(projectB, 0);
        // Project C declares Carol as a related House, so Carol may not vote for it.
        projects[2] = _project(projectC, carolHouse);
        input = GrowthBudgetGovernor.RoundInput({
            expectedRoundId: 1,
            asset: IERC20(address(usd)),
            budget: BUDGET,
            weightEpochId: weightEpoch,
            votingStart: uint64(block.timestamp + 1),
            votingEnd: uint64(block.timestamp + 1 + 3 days),
            // Draft values: the quorum, the cap, the window and the milestones are all D-K6 and undecided.
            quorumBps: 3_000,
            projectCapBps: 5_000,
            termsHash: keccak256("growth-round-terms-draft-v1"),
            projects: projects
        });
    }

    function _open() internal returns (uint256 roundId) {
        vm.prank(timelock);
        roundId = governor.openRound(_input());
        vm.warp(block.timestamp + 2);
    }

    function _one(uint256 value) internal pure returns (uint256[] memory out) {
        out = new uint256[](1);
        out[0] = value;
    }

    function _two(uint256 a, uint256 b) internal pure returns (uint256[] memory out) {
        out = new uint256[](2);
        out[0] = a;
        out[1] = b;
    }

    function _closeVoting(uint256 roundId) internal {
        vm.warp(governor.roundOf(roundId).votingEnd);
    }

    // ============ GB01 ============

    function test_GB01_TheConstructorBuildsItsOwnEscrowAndKeepsNothingForTheDeployer() public {
        assertEq(escrow.GOVERNOR(), address(governor), "the escrow answers to this governor only");
        assertTrue(governor.hasRole(adminRole, timelock));
        assertTrue(governor.hasRole(guardianRole, guardian));
        assertFalse(governor.hasRole(adminRole, address(this)), "the deployer kept nothing");
        assertEq(escrow.unallocated(IERC20(address(usd))), BUDGET, "the budget is here and unspoken for");

        vm.expectRevert(GrowthBudgetGovernor.ZeroAddress.selector);
        this.deployGovernor(address(0), guardian, registry, seats, power);
        vm.expectRevert(GrowthBudgetGovernor.ZeroAddress.selector);
        this.deployGovernor(timelock, guardian, registry, seats, SeatPowerController(address(0)));
        vm.expectRevert(GrantEscrow.ZeroAddress.selector);
        this.deployEscrow(address(0));
    }

    // ============ GB02: a round cannot open on weights that are still moving ============

    function test_GB02_ARoundNeedsSettledWeightsAndABudgetAlreadyHeld() public {
        GrowthBudgetGovernor.RoundInput memory input = _input();

        // The epoch that has not closed yet: its figures are still growing.
        uint64 live = epochs.epochAt(block.timestamp);
        input.weightEpochId = live;
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.EpochNotSettled.selector, live));
        governor.openRound(input);
        input.weightEpochId = weightEpoch;

        // A closed epoch whose positions have not all been accrued past its end is refused too. A fresh
        // accounting contract is the honest way to reach that state: on the live one every position was poked
        // in setUp, and a position opened now would be checkpointed past the epoch immediately.
        SeatPowerController fresh = new SeatPowerController(timelock, seats, epochs);
        GrowthBudgetGovernor pending = this.deployGovernor(timelock, guardian, registry, seats, fresh);
        usd.mint(address(pending.ESCROW()), BUDGET);
        fresh.poke(1);
        fresh.poke(2);
        assertFalse(fresh.isEpochSettled(weightEpoch, seats.positionCount()), "one position is still behind");
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.EpochNotSettled.selector, weightEpoch));
        pending.openRound(input);
        fresh.poke(3);
        assertTrue(fresh.isEpochSettled(weightEpoch, seats.positionCount()), "and now the epoch is final");
        vm.prank(timelock);
        pending.openRound(input);

        input.budget = BUDGET + 1;
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.BudgetNotHeld.selector, BUDGET + 1, BUDGET));
        governor.openRound(input);
        input.budget = BUDGET;

        input.expectedRoundId = 2;
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.InvalidRoundId.selector, uint256(1)));
        governor.openRound(input);
        input.expectedRoundId = 1;

        input.quorumBps = 0;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.quorumBps = 3_000;

        input.projects[0].milestoneBps[0] = 3_334;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidMilestones.selector);
        governor.openRound(input);
        input.projects[0].milestoneBps[0] = 3_333;

        input.projects[1].recipient = address(0);
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidProjects.selector);
        governor.openRound(input);
        input.projects[1].recipient = projectB;

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        governor.openRound(input);

        vm.prank(timelock);
        uint256 roundId = governor.openRound(input);
        GrowthBudgetGovernor.Round memory round = governor.roundOf(roundId);
        assertEq(round.totalWeight, power.epochPower(weightEpoch), "the weights are the epoch's own total");
        assertEq(uint8(round.status), uint8(GrowthBudgetGovernor.Status.Voting));
        assertEq(governor.milestonesOf(roundId, 1).length, 3);
    }

    // ============ GB03: who may vote, with what, and for whom ============

    function test_GB03_OnlyAHouseOwnerVotes_WithItsOwnWeight_AndNotForItsOwnProject() public {
        uint256 roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);
        assertGt(aliceWeight, 0, "alice earned seat power in the weight epoch");

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotHouseOwner.selector, aliceHouse, bob));
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight));

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.OverWeight.selector, aliceWeight + 1, aliceWeight));
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight + 1));

        // Carol is declared related to project 3 and may not vote for it.
        uint256 carolWeight = power.houseEpochPower(carolHouse, weightEpoch);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.RelatedParty.selector, uint256(3), carolHouse));
        governor.vote(roundId, carolHouse, _one(3), _one(carolWeight));
        // But may vote for the others.
        vm.prank(carol);
        governor.vote(roundId, carolHouse, _one(1), _one(carolWeight));
        assertEq(governor.votedFor(roundId, carolHouse, 1), carolWeight);

        // Changing a vote replaces it entirely, in the tallies as well as the record.
        vm.prank(carol);
        governor.vote(roundId, carolHouse, _two(1, 2), _two(carolWeight / 4, carolWeight / 4));
        assertEq(governor.votedFor(roundId, carolHouse, 1), carolWeight / 4, "the old vote is gone");
        assertEq(governor.weightCast(roundId, carolHouse), carolWeight / 2, "and only the new one counts");
        assertEq(governor.roundOf(roundId).votesCast, carolWeight / 2);
        assertEq(governor.projectOf(roundId, 1).votes, carolWeight / 4);

        _closeVoting(roundId);
        vm.prank(carol);
        vm.expectRevert(
            abi.encodeWithSelector(GrowthBudgetGovernor.VotingClosed.selector, governor.roundOf(roundId).votingEnd)
        );
        governor.vote(roundId, carolHouse, _one(1), _one(1));
    }

    // ============ GB04: below quorum, the whole budget stays ============

    function test_GB04_ARoundBelowItsQuorumAwardsNothing() public {
        uint256 roundId = _open();
        uint256 carolWeight = power.houseEpochPower(carolHouse, weightEpoch);
        vm.prank(carol);
        governor.vote(roundId, carolHouse, _one(1), _one(carolWeight));

        _closeVoting(roundId);
        governor.finalise(roundId);

        GrowthBudgetGovernor.Round memory round = governor.roundOf(roundId);
        assertEq(uint8(round.status), uint8(GrowthBudgetGovernor.Status.Failed), "carol alone is 10% of the weight");
        assertEq(round.awarded, 0);
        assertEq(round.retained, BUDGET, "the whole budget is retained");
        assertEq(escrow.allocated(address(usd)), 0, "and nothing is spoken for");
        assertEq(escrow.unallocated(IERC20(address(usd))), BUDGET);
    }

    // ============ GB05: the cap caps, and its leftover is retained ============

    function test_GB05_TheCapCapsAndWhatItLeavesIsRetained() public {
        uint256 roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);
        uint256 bobWeight = power.houseEpochPower(bobHouse, weightEpoch);
        // Alice (600 seats) backs project 1; Bob (300) backs project 2. Project 1 would take 2/3 of the budget,
        // but the cap is 50%.
        vm.prank(alice);
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight));
        vm.prank(bob);
        governor.vote(roundId, bobHouse, _one(2), _one(bobWeight));

        _closeVoting(roundId);
        governor.finalise(roundId);

        GrowthBudgetGovernor.Round memory round = governor.roundOf(roundId);
        uint256 cap = (BUDGET * 5_000) / 10_000;
        uint256 votes = aliceWeight + bobWeight;
        uint256 expectedTwo = (BUDGET * bobWeight) / votes;
        assertEq(uint8(round.status), uint8(GrowthBudgetGovernor.Status.Decided));
        assertEq(governor.projectOf(roundId, 1).award, cap, "project 1 is held at the cap");
        assertEq(governor.projectOf(roundId, 2).award, expectedTwo, "project 2 takes its own share, uncapped");
        assertEq(governor.projectOf(roundId, 3).award, 0, "a project nobody voted for takes nothing");
        // The cap's leftover is NOT handed to project 2.
        assertEq(round.awarded, cap + expectedTwo);
        assertEq(round.retained, BUDGET - cap - expectedTwo, "the cap's leftover and the floors stay behind");
        assertEq(round.awarded + round.retained, BUDGET, "and the budget is whole");
        assertEq(escrow.allocated(address(usd)), round.awarded, "only the awards are spoken for");
        assertEq(escrow.unallocated(IERC20(address(usd))), round.retained);
    }

    // ============ GB06: milestones ============

    function test_GB06_AGrantIsPaidOneMilestoneAtATimeAndAddsUpExactly() public {
        uint256 roundId = _decidedRound();
        uint256 award = governor.projectOf(roundId, 1).award;

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, adminRole)
        );
        governor.confirmMilestone(roundId, 1, 0);

        vm.startPrank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownMilestone.selector, uint256(1), uint256(3)));
        governor.confirmMilestone(roundId, 1, 3);
        governor.confirmMilestone(roundId, 1, 0);
        assertEq(usd.balanceOf(projectA), (award * 3_333) / 10_000, "the first milestone, and only it");
        vm.expectRevert(
            abi.encodeWithSelector(GrowthBudgetGovernor.MilestoneAlreadyConfirmed.selector, uint256(1), uint256(0))
        );
        governor.confirmMilestone(roundId, 1, 0);
        governor.confirmMilestone(roundId, 1, 1);
        governor.confirmMilestone(roundId, 1, 2);
        vm.stopPrank();

        assertEq(usd.balanceOf(projectA), award, "the milestones add up to the award, to the atom");
        assertEq(governor.projectOf(roundId, 1).released, award);
        assertEq(escrow.allocated(address(usd)), governor.roundOf(roundId).awarded - award, "and only this one paid");

        // Project 2's award does not divide by the milestone shape, so the last milestone has to carry the
        // rounding or the grant would never quite add up. (An even split hides this — found by mutation.)
        uint256 second = governor.projectOf(roundId, 2).award;
        assertTrue((second * 3_333) % 10_000 != 0, "this award really does have a remainder to place");
        vm.startPrank(timelock);
        governor.confirmMilestone(roundId, 2, 0);
        governor.confirmMilestone(roundId, 2, 1);
        governor.confirmMilestone(roundId, 2, 2);
        vm.stopPrank();
        assertEq(usd.balanceOf(projectB), second, "to the atom, again");
        assertEq(escrow.allocated(address(usd)), 0, "every award of this round is paid out");
    }

    // ============ GB07: a grant that is not delivered can be stopped ============

    function test_GB07_StoppingAGrantReturnsWhatWasNotReleasedAndNothingElse() public {
        uint256 roundId = _decidedRound();
        uint256 award = governor.projectOf(roundId, 1).award;
        uint256 freeBefore = escrow.unallocated(IERC20(address(usd)));

        vm.startPrank(timelock);
        governor.confirmMilestone(roundId, 1, 0);
        uint256 paid = usd.balanceOf(projectA);
        governor.cancelGrant(roundId, 1);
        vm.stopPrank();

        assertEq(usd.balanceOf(projectA), paid, "what was released stays released");
        assertEq(escrow.unallocated(IERC20(address(usd))), freeBefore + award - paid, "the rest goes back to the pool");
        vm.startPrank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.GrantCancelled.selector, uint256(1)));
        governor.confirmMilestone(roundId, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.GrantCancelled.selector, uint256(1)));
        governor.cancelGrant(roundId, 1);
        vm.stopPrank();
    }

    // ============ GB08: what the escrow refuses ============

    function test_GB08_TheEscrowAnswersToNobodyButItsGovernor() public {
        uint256 roundId = _decidedRound();
        address[3] memory who = [timelock, guardian, alice];
        for (uint256 i = 0; i < who.length; i++) {
            vm.startPrank(who[i]);
            vm.expectRevert(GrantEscrow.NotGovernor.selector);
            escrow.release(roundId, 1, IERC20(address(usd)), who[i], 1);
            vm.expectRevert(GrantEscrow.NotGovernor.selector);
            escrow.allocate(roundId, 1, IERC20(address(usd)), 1);
            vm.expectRevert(GrantEscrow.NotGovernor.selector);
            escrow.cancel(roundId, 1, IERC20(address(usd)), 1);
            vm.expectRevert(GrantEscrow.NotGovernor.selector);
            escrow.returnUnallocated(IERC20(address(usd)), who[i], 1);
            vm.stopPrank();
        }
        // And the Timelock can only send back what no round has promised.
        uint256 free = escrow.unallocated(IERC20(address(usd)));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrantEscrow.NotUnallocated.selector, free + 1, free));
        governor.returnUnallocated(IERC20(address(usd)), timelock, free + 1);
        vm.prank(timelock);
        governor.returnUnallocated(IERC20(address(usd)), timelock, free);
        assertEq(usd.balanceOf(timelock), free);
        assertGe(usd.balanceOf(address(escrow)), escrow.allocated(address(usd)), "the awards are still covered");
    }

    // ============ GB09: a round can be dropped before it is decided ============

    function test_GB09_OnlyTheGuardianOrTheTimelockCanVoidAndOnlyBeforeItIsDecided() public {
        uint256 roundId = _open();
        vm.prank(alice);
        vm.expectRevert(GrowthBudgetGovernor.NotAuthorizedToVoid.selector);
        governor.void(roundId);
        vm.prank(guardian);
        governor.void(roundId);
        assertEq(uint8(governor.roundOf(roundId).status), uint8(GrowthBudgetGovernor.Status.Voided));
        assertEq(escrow.unallocated(IERC20(address(usd))), BUDGET, "the whole budget is still unspoken for");

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotVoting.selector, roundId));
        governor.vote(roundId, aliceHouse, _one(1), _one(1));
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotVoting.selector, roundId));
        governor.finalise(roundId);
    }

    // ============ GB11: the escrow's own guards, reached directly ============

    /// @dev Through the governor an allocation is always covered and a release is always within the award, so
    /// these are the last line of defence. A mutation showed they had no test at all.
    function test_GB11_TheEscrowRefusesWhatItDoesNotHoldAndWhatItHasNotPromised() public {
        GrantEscrow bare = this.deployEscrow(address(this));
        usd.mint(address(bare), 100);
        vm.expectRevert(abi.encodeWithSelector(GrantEscrow.NotUnallocated.selector, uint256(101), uint256(100)));
        bare.allocate(1, 1, IERC20(address(usd)), 101);
        bare.allocate(1, 1, IERC20(address(usd)), 60);
        assertEq(bare.unallocated(IERC20(address(usd))), 40, "the rest is still free");
        // A second allocation may only take what is left.
        vm.expectRevert(abi.encodeWithSelector(GrantEscrow.NotUnallocated.selector, uint256(41), uint256(40)));
        bare.allocate(1, 2, IERC20(address(usd)), 41);
        vm.expectRevert(abi.encodeWithSelector(GrantEscrow.NotAllocated.selector, uint256(61), uint256(60)));
        bare.release(1, 1, IERC20(address(usd)), alice, 61);
        vm.expectRevert(abi.encodeWithSelector(GrantEscrow.NotAllocated.selector, uint256(61), uint256(60)));
        bare.cancel(1, 1, IERC20(address(usd)), 61);
        bare.release(1, 1, IERC20(address(usd)), alice, 60);
        assertEq(usd.balanceOf(alice), 60);
        assertEq(bare.allocated(address(usd)), 0);
        assertEq(bare.unallocated(IERC20(address(usd))), 40, "and what was never promised is untouched");
    }

    // ============ GB10: the round identity, over random votes ============

    function testFuzz_GB10_AwardsPlusRetainedIsAlwaysTheBudget(uint256 seed) public {
        uint256 roundId = _open();
        address[3] memory owners = [alice, bob, carol];
        uint256[3] memory houses = [aliceHouse, bobHouse, carolHouse];
        for (uint256 i = 0; i < 3; i++) {
            uint256 draw = uint256(keccak256(abi.encode(seed, i)));
            uint256 available = power.houseEpochPower(houses[i], weightEpoch);
            uint256 weight = bound(draw, 0, available);
            if (weight == 0) continue;
            uint256 projectId = (draw >> 8) % 3 + 1;
            if (governor.relatedHouse(roundId, projectId, houses[i])) projectId = projectId % 3 + 1;
            if (governor.relatedHouse(roundId, projectId, houses[i])) continue;
            vm.prank(owners[i]);
            governor.vote(roundId, houses[i], _one(projectId), _one(weight));
        }
        _closeVoting(roundId);
        governor.finalise(roundId);

        GrowthBudgetGovernor.Round memory round = governor.roundOf(roundId);
        uint256 cap = (BUDGET * round.projectCapBps) / 10_000;
        uint256 summed;
        for (uint256 id = 1; id <= round.projectCount; id++) {
            uint256 award = governor.projectOf(roundId, id).award;
            assertLe(award, cap, "no project passes the cap");
            summed += award;
        }
        assertEq(summed, round.awarded, "the projects add up to what was awarded");
        assertEq(round.awarded + round.retained, BUDGET, "awarded + retained == budget");
        assertEq(escrow.allocated(address(usd)), round.awarded, "and the escrow agrees");
        assertGe(usd.balanceOf(address(escrow)), escrow.allocated(address(usd)), "cover");
    }

    // ============ GB12: every governance figure is checked on its own ============

    /// @dev Each field is broken alone and then put back, so a refusal is proved to come from that field rather
    /// than from something the previous attempt left behind: the same call opens the round at the end.
    function test_GB12_EachGovernanceFigureIsCheckedOnItsOwn() public {
        GrowthBudgetGovernor.RoundInput memory input = _input();
        uint16 overBps = uint16(governor.BPS() + 1);

        input.asset = IERC20(address(0));
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.asset = IERC20(address(usd));

        input.budget = 0;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.budget = BUDGET;

        // The terms a grant is given under are part of the round, not an optional note beside it.
        input.termsHash = bytes32(0);
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.termsHash = keccak256("growth-round-terms-draft-v1");

        // A window that already began would take votes nobody had the chance to answer.
        input.votingStart = uint64(block.timestamp - 1);
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.votingStart = uint64(block.timestamp + 1);

        // A window of no length is not a window.
        input.votingEnd = input.votingStart;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.votingEnd = uint64(block.timestamp + 1 + 3 days);

        // A quorum above the whole weight could never be met; GB02 has the other end of the same check.
        input.quorumBps = overBps;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.quorumBps = 3_000;

        // A cap of nothing would award nothing to anybody, whatever the vote said.
        input.projectCapBps = 0;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);

        // A cap above the whole budget is not "no cap": it is a figure nobody checked.
        input.projectCapBps = overBps;
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidConfig.selector);
        governor.openRound(input);
        input.projectCapBps = 5_000;

        input.projects = new GrowthBudgetGovernor.ProjectInput[](0);
        vm.prank(timelock);
        vm.expectRevert(GrowthBudgetGovernor.InvalidProjects.selector);
        governor.openRound(input);

        // Everything put back, the round opens, and none of the refusals above left a mark.
        input = _input();
        vm.prank(timelock);
        uint256 roundId = governor.openRound(input);
        assertEq(roundId, 1, "not one refused attempt consumed a round id");
        assertEq(governor.roundCount(), 1);
        assertEq(governor.roundOf(roundId).projectCount, 3);
        assertEq(governor.roundOf(roundId).projectCapBps, 5_000, "and the round runs by the figures that passed");
    }

    // ============ GB13: a settled epoch that carries no weight ============

    /// @dev An epoch with no seats in it has nothing left to accrue, so it reads as settled, and it is still no
    /// basis for a vote: weighting by zero would make the quorum meaningless. The refusal names the epoch, and
    /// it comes before the budget is looked at, so an empty escrow is not what is being reported.
    function test_GB13_AnEpochWithNoSeatsInItIsNoBasisForAVote() public {
        SeatController bare =
            new SeatController(timelock, guardian, registry, IERC20(address(pot)), K, N_CAP, 1 days, 1 days);
        SeatPowerController barePower = new SeatPowerController(timelock, bare, epochs);
        GrowthBudgetGovernor idle = this.deployGovernor(timelock, guardian, registry, bare, barePower);

        assertEq(bare.positionCount(), 0, "no seat was ever taken on this ledger");
        assertTrue(barePower.isEpochSettled(weightEpoch, bare.positionCount()), "so nothing is still moving");
        assertEq(barePower.epochPower(weightEpoch), 0, "and the epoch carries no weight at all");
        assertEq(idle.ESCROW().unallocated(IERC20(address(usd))), 0, "the escrow holds nothing either");

        GrowthBudgetGovernor.RoundInput memory input = _input();
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.EpochNotSettled.selector, weightEpoch));
        idle.openRound(input);
        assertEq(idle.roundCount(), 0, "no round was opened over an empty electorate");
    }

    // ============ GB14: what a ballot has to look like ============

    function test_GB14_ABallotIsCheckedBeforeAnyWeightMoves() public {
        uint256 roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);
        address late = address(0xDA5E);

        // A round that was never opened is not a round to vote in.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(99)));
        governor.vote(99, aliceHouse, _one(1), _one(aliceWeight));

        // One weight per project, and at least one of each: a ballot with no weights beside it is not a vote.
        vm.prank(alice);
        vm.expectRevert(GrowthBudgetGovernor.InvalidProjects.selector);
        governor.vote(roundId, aliceHouse, _two(1, 2), _one(aliceWeight));

        vm.prank(alice);
        vm.expectRevert(GrowthBudgetGovernor.InvalidProjects.selector);
        governor.vote(roundId, aliceHouse, new uint256[](0), new uint256[](0));

        // Only the projects this round listed, and they are numbered from one.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownProject.selector, roundId, uint256(0)));
        governor.vote(roundId, aliceHouse, _one(0), _one(aliceWeight));

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownProject.selector, roundId, uint256(4)));
        governor.vote(roundId, aliceHouse, _one(4), _one(aliceWeight));

        // A House that earned nothing in the weight epoch has nothing to cast, however real it is now.
        vm.prank(sale);
        uint256 lateHouse = registry.register(late, true);
        assertEq(power.houseEpochPower(lateHouse, weightEpoch), 0, "registered after the weights were frozen");
        vm.prank(late);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NoWeight.selector, lateHouse));
        governor.vote(roundId, lateHouse, _one(1), _one(1));

        // None of it moved a tally.
        assertEq(governor.roundOf(roundId).votesCast, 0, "not one of those ballots was counted");
        assertEq(governor.projectOf(roundId, 1).votes, 0);
    }

    // ============ GB15: a zero weight is not a vote for anything ============

    function test_GB15_AZeroWeightIsSkippedAndAVoteOfNothingIsNotAVote() public {
        uint256 roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);

        // Every weight zero: nothing is recorded, and the ballot is refused rather than counted as an
        // abstention that would still push the round over its quorum.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.OverWeight.selector, uint256(0), aliceWeight));
        governor.vote(roundId, aliceHouse, _two(1, 2), _two(0, 0));
        assertEq(governor.roundOf(roundId).votesCast, 0, "a vote of nothing left nothing behind");

        // A zero beside a real weight is skipped, not stored: project 2 is left exactly as it was.
        vm.prank(alice);
        governor.vote(roundId, aliceHouse, _two(1, 2), _two(aliceWeight, 0));
        assertEq(governor.votedFor(roundId, aliceHouse, 1), aliceWeight);
        assertEq(governor.votedFor(roundId, aliceHouse, 2), 0, "a zero weight leaves no record");
        assertEq(governor.projectOf(roundId, 2).votes, 0, "and no tally");
        assertEq(governor.weightCast(roundId, aliceHouse), aliceWeight, "only the real weight was cast");
        assertEq(governor.roundOf(roundId).votesCast, aliceWeight);
    }

    // ============ GB16: a project may appear once in a ballot ============

    /// @dev A repeated project would make "a later vote replaces the earlier one entirely" ambiguous, because
    /// the replacement walks each project once. What is guarded is the entry that was stored, not the position
    /// in the list: the same project twice is fine when the first of them was a skipped zero.
    function test_GB16_AProjectMayAppearOnceInABallot() public {
        uint256 roundId = _open();
        uint256 bobWeight = power.houseEpochPower(bobHouse, weightEpoch);

        vm.prank(bob);
        vm.expectRevert(GrowthBudgetGovernor.InvalidProjects.selector);
        governor.vote(roundId, bobHouse, _two(2, 2), _two(bobWeight / 2, bobWeight / 2));
        assertEq(governor.projectOf(roundId, 2).votes, 0, "the refused ballot left no half behind");
        assertEq(governor.weightCast(roundId, bobHouse), 0);

        vm.prank(bob);
        governor.vote(roundId, bobHouse, _two(2, 2), _two(0, bobWeight));
        assertEq(governor.votedFor(roundId, bobHouse, 2), bobWeight, "the skipped zero stored nothing to clash with");
        assertEq(governor.projectOf(roundId, 2).votes, bobWeight);
        assertEq(governor.weightCast(roundId, bobHouse), bobWeight);

        // And in the other order, where the entry the guard would have read is one the skip never wrote.
        vm.prank(bob);
        governor.vote(roundId, bobHouse, _two(1, 1), _two(bobWeight, 0));
        assertEq(governor.votedFor(roundId, bobHouse, 1), bobWeight, "a trailing zero is not a second entry");
        assertEq(governor.votedFor(roundId, bobHouse, 2), 0, "and the earlier ballot was replaced entirely");
        assertEq(governor.projectOf(roundId, 1).votes, bobWeight);
        assertEq(governor.roundOf(roundId).votesCast, bobWeight);
    }

    // ============ GB17: settled only after its window, dropped only before it is settled ============

    function test_GB17_ARoundIsSettledAfterItsWindowAndDroppedOnlyBeforeThat() public {
        uint256 roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);

        // The window is still open, so the arithmetic is not final and nobody may run it.
        vm.expectRevert(
            abi.encodeWithSelector(GrowthBudgetGovernor.VotingOpen.selector, governor.roundOf(roundId).votingEnd)
        );
        governor.finalise(roundId);

        vm.prank(alice);
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight));
        _closeVoting(roundId);
        governor.finalise(roundId);
        assertEq(uint8(governor.roundOf(roundId).status), uint8(GrowthBudgetGovernor.Status.Decided));

        // Once it is decided it cannot be dropped, by the Guardian or by the Timelock: the escrow has already
        // promised the money, and voiding it would leave the promise behind with nothing to answer for it.
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotVoting.selector, roundId));
        governor.void(roundId);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotVoting.selector, roundId));
        governor.void(roundId);

        // And it cannot be settled twice, which would allocate the same budget again.
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotVoting.selector, roundId));
        governor.finalise(roundId);
        assertEq(uint8(governor.roundOf(roundId).status), uint8(GrowthBudgetGovernor.Status.Decided));
        assertEq(governor.roundOf(roundId).awarded, escrow.allocated(address(usd)), "the escrow promised it once");
    }

    // ============ GB18: a share too small to pay is retained, not owed ============

    /// @dev With a small enough budget a project's share of it floors to nothing. That project keeps its votes
    /// and gets no grant, and what it did not get is retained rather than pushed onto the other projects.
    function test_GB18_AShareThatFloorsToNothingIsRetained() public {
        GrowthBudgetGovernor.RoundInput memory input = _input();
        input.budget = 3;
        // No cap, so the only thing shrinking a share here is the arithmetic itself.
        input.projectCapBps = uint16(governor.BPS());
        vm.prank(timelock);
        uint256 roundId = governor.openRound(input);
        vm.warp(block.timestamp + 2);

        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);
        vm.prank(alice);
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight));
        vm.prank(carol);
        governor.vote(roundId, carolHouse, _one(2), _one(1));

        _closeVoting(roundId);
        vm.recordLogs();
        governor.finalise(roundId);

        // An award of nothing is not an allocation: the escrow's ledger must not show a grant that does not
        // exist, so the settlement walks past project 2 rather than promising it zero.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 allocations;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == GrantEscrow.Allocated.selector) {
                allocations++;
                assertEq(uint256(logs[i].topics[2]), 1, "the one allocation is project 1's");
            }
        }
        assertEq(allocations, 1, "one project was promised anything at all");

        assertEq(governor.projectOf(roundId, 2).votes, 1, "project 2 was voted for");
        assertEq(governor.projectOf(roundId, 2).award, 0, "and its share of three units floors to nothing");
        assertEq(
            governor.projectOf(roundId, 1).award, (3 * aliceWeight) / (aliceWeight + 1), "project 1 takes its share"
        );
        assertEq(governor.roundOf(roundId).awarded, governor.projectOf(roundId, 1).award);
        assertEq(governor.roundOf(roundId).retained, 3 - governor.roundOf(roundId).awarded, "the rest is retained");
        assertEq(escrow.allocated(address(usd)), governor.roundOf(roundId).awarded, "the escrow promised only that");

        // Nothing was promised to project 2, so there is nothing to stop.
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NothingToCancel.selector, uint256(2)));
        governor.cancelGrant(roundId, 2);
    }

    // ============ GB19: a grant belongs to a decided round ============

    function test_GB19_PayingAndStoppingNeedARoundThatWasDecided() public {
        uint256 roundId = _open();
        uint256 carolWeight = power.houseEpochPower(carolHouse, weightEpoch);

        // Still voting: no award exists yet to pay out of or to take back.
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotDecided.selector, roundId));
        governor.confirmMilestone(roundId, 1, 0);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotDecided.selector, roundId));
        governor.cancelGrant(roundId, 1);

        // Failed below its quorum: the budget went back to unallocated, so the same two refusals hold.
        vm.prank(carol);
        governor.vote(roundId, carolHouse, _one(1), _one(carolWeight));
        _closeVoting(roundId);
        governor.finalise(roundId);
        assertEq(uint8(governor.roundOf(roundId).status), uint8(GrowthBudgetGovernor.Status.Failed));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotDecided.selector, roundId));
        governor.confirmMilestone(roundId, 1, 0);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NotDecided.selector, roundId));
        governor.cancelGrant(roundId, 1);
        assertEq(escrow.unallocated(IERC20(address(usd))), BUDGET, "and the budget is still whole");

        // A round that was never opened reports itself as such, rather than as one that is not decided.
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(99)));
        governor.confirmMilestone(99, 1, 0);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(99)));
        governor.cancelGrant(99, 1);
    }

    // ============ GB20: a grant paid in full has nothing left to stop ============

    function test_GB20_NothingIsLeftToStopOnceEveryMilestoneIsPaid() public {
        uint256 roundId = _decidedRound();
        uint256 award = governor.projectOf(roundId, 1).award;
        assertGt(award, 0, "project 1 was awarded something to pay");

        for (uint256 index = 0; index < 3; index++) {
            vm.prank(timelock);
            governor.confirmMilestone(roundId, 1, index);
        }
        assertEq(usd.balanceOf(projectA), award, "the recipient has the whole award");
        assertEq(governor.projectOf(roundId, 1).released, award);

        // Stopping it now would take back nothing, so it is refused rather than recorded as a stop that
        // returned zero: a cancelled grant is a statement about money still owed.
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.NothingToCancel.selector, uint256(1)));
        governor.cancelGrant(roundId, 1);
        assertFalse(governor.projectOf(roundId, 1).cancelled, "and the grant is not marked stopped");

        // A project id the round never listed is refused before anything about a grant is read.
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownProject.selector, roundId, uint256(0)));
        governor.cancelGrant(roundId, 0);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownProject.selector, roundId, uint256(4)));
        governor.confirmMilestone(roundId, 4, 0);
    }

    // ============ GB21: a round that does not exist is not an empty round ============

    function test_GB21_TheViewsAndTheSettlementRefuseARoundNeverOpened() public {
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(1)));
        governor.roundOf(1);

        uint256 roundId = _open();
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, roundId + 1));
        governor.roundOf(roundId + 1);

        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(7)));
        governor.finalise(7);
        vm.expectRevert(abi.encodeWithSelector(GrowthBudgetGovernor.UnknownRound.selector, uint256(7)));
        governor.void(7);

        // The project view answers with a blank rather than a guess; the round's own count is what says how
        // many projects there are to ask about.
        assertEq(governor.projectOf(roundId, 9).recipient, address(0));
        assertEq(governor.milestonesOf(roundId, 9).length, 0);
        assertEq(governor.roundOf(roundId).projectCount, 3);
    }

    function _decidedRound() internal returns (uint256 roundId) {
        roundId = _open();
        uint256 aliceWeight = power.houseEpochPower(aliceHouse, weightEpoch);
        uint256 bobWeight = power.houseEpochPower(bobHouse, weightEpoch);
        vm.prank(alice);
        governor.vote(roundId, aliceHouse, _one(1), _one(aliceWeight));
        vm.prank(bob);
        governor.vote(roundId, bobHouse, _one(2), _one(bobWeight));
        _closeVoting(roundId);
        governor.finalise(roundId);
    }
}
