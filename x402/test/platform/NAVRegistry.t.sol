// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {NAVRegistry} from "../../src/platform/NAVRegistry.sol";

/// @dev K3-4 (P3-NAV-CONTRACT): `b = A / S_complete`, recorded so it cannot be inflated and history cannot be
/// rewritten. The chain cannot check a past block's prices — the challenge period and the published evidence
/// are for that — but it can and does check that a snapshot's own figures agree with each other.
contract NAVRegistryTest is Test {
    NAVRegistry internal nav;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal stranger = address(0x57);

    uint256 internal constant CHALLENGE = 600;
    uint256 internal constant SCALE = 1e18;

    bytes32 internal adminRole;
    bytes32 internal publisherRole;
    bytes32 internal confirmerRole;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(1_000_000);
        nav = new NAVRegistry(timelock, guardian, CHALLENGE);
        adminRole = nav.DEFAULT_ADMIN_ROLE();
        publisherRole = nav.PUBLISHER_ROLE();
        confirmerRole = nav.CONFIRMER_ROLE();
        vm.startPrank(timelock);
        nav.grantRole(publisherRole, publisher);
        nav.grantRole(confirmerRole, confirmer);
        vm.stopPrank();
    }

    function deployRegistry(address timelock_, address guardian_, uint256 challenge) external returns (NAVRegistry) {
        return new NAVRegistry(timelock_, guardian_, challenge);
    }

    function _input(uint256 id, uint64 fromBlock, uint64 toBlock)
        internal
        pure
        returns (NAVRegistry.SnapshotInput memory)
    {
        return NAVRegistry.SnapshotInput({
            expectedId: id,
            epochId: 4,
            fromBlock: fromBlock,
            toBlock: toBlock,
            externalAssets: 3_000_000e18,
            externalLiabilities: 500_000e18,
            completeSupply: 8_000_000e18,
            inputsHash: keccak256("nav-evidence-v1"),
            algorithmVersion: keccak256("nav-calculator-v1")
        });
    }

    function _proposeAndConfirm(uint256 id, uint64 fromBlock, uint64 toBlock) internal {
        vm.prank(publisher);
        nav.propose(_input(id, fromBlock, toBlock));
        vm.warp(block.timestamp + CHALLENGE);
        vm.prank(confirmer);
        nav.confirm(id);
    }

    // ============ NV01 ============

    function test_NV01_TheConstructorKeepsNothingForTheDeployer() public {
        assertTrue(nav.hasRole(adminRole, timelock) && nav.hasRole(nav.GUARDIAN_ROLE(), guardian));
        assertFalse(nav.hasRole(adminRole, address(this)), "the deployer kept nothing");
        assertEq(nav.SCALE(), SCALE);
        vm.expectRevert(NAVRegistry.ZeroAddress.selector);
        this.deployRegistry(address(0), guardian, CHALLENGE);
        vm.expectRevert(NAVRegistry.InvalidConfig.selector);
        this.deployRegistry(timelock, guardian, 0);
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.UnknownSnapshot.selector, uint256(1)));
        nav.snapshotOf(1);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        nav.latestValid(1 days);
    }

    // ============ NV02: a publisher cannot state a backing of its own ============

    function test_NV02_TheArithmeticIsRedoneOnChain() public {
        vm.prank(publisher);
        uint256 id = nav.propose(_input(1, 900_000, 999_999));
        NAVRegistry.Snapshot memory snapshot = nav.snapshotOf(id);
        assertEq(snapshot.netAssets, 2_500_000e18, "A = assets - liabilities");
        assertEq(snapshot.backingPerPot, (2_500_000e18 * SCALE) / 8_000_000e18, "b = A / S_complete");
        assertEq(snapshot.chainId, block.chainid, "the chain is recorded");
        assertEq(uint8(snapshot.status), uint8(NAVRegistry.Status.Proposed));
        assertEq(snapshot.challengeDeadline, uint64(block.timestamp + CHALLENGE));
    }

    // ============ NV03: what a proposal must be ============

    function test_NV03_AProposalThatDoesNotHoldTogetherIsRefused() public {
        NAVRegistry.SnapshotInput memory input = _input(1, 900_000, 999_999);
        vm.startPrank(publisher);

        input.expectedId = 2;
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.InvalidId.selector, uint256(1)));
        nav.propose(input);
        input.expectedId = 1;

        input.toBlock = input.fromBlock;
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.InvalidRange.selector, input.fromBlock, input.fromBlock));
        nav.propose(input);
        input.toBlock = 999_999;

        input.completeSupply = 0;
        vm.expectRevert(NAVRegistry.NoSupply.selector);
        nav.propose(input);
        input.completeSupply = 8_000_000e18;

        // Owing more externally than it holds is not a negative backing; it is an input nobody should publish.
        input.externalLiabilities = input.externalAssets + 1;
        vm.expectRevert(
            abi.encodeWithSelector(NAVRegistry.InsolventInput.selector, input.externalAssets, input.externalAssets + 1)
        );
        nav.propose(input);
        input.externalLiabilities = 500_000e18;

        input.inputsHash = bytes32(0);
        vm.expectRevert(NAVRegistry.MissingEvidence.selector);
        nav.propose(input);
        input.inputsHash = keccak256("nav-evidence-v1");

        input.algorithmVersion = bytes32(0);
        vm.expectRevert(NAVRegistry.MissingEvidence.selector);
        nav.propose(input);
        vm.stopPrank();

        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, publisherRole)
        );
        nav.propose(_input(1, 900_000, 999_999));
    }

    // ============ NV04: history only moves forward ============

    function test_NV04_HistoryIsAppendOnly() public {
        _proposeAndConfirm(1, 900_000, 999_999);
        assertEq(nav.lastToBlock(), 999_999);

        vm.startPrank(publisher);
        // The same range again, or an earlier one, would restate a period that is already settled.
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.NotAfterLastSnapshot.selector, uint64(999_999)));
        nav.propose(_input(2, 900_000, 999_999));
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.NotAfterLastSnapshot.selector, uint64(999_999)));
        nav.propose(_input(2, 800_000, 999_998));
        vm.roll(1_100_001);
        nav.propose(_input(2, 1_000_000, 1_100_000));
        vm.stopPrank();

        // And the confirmed one is unchanged by anything that came after it.
        NAVRegistry.Snapshot memory first = nav.snapshotOf(1);
        assertEq(uint8(first.status), uint8(NAVRegistry.Status.Confirmed));
        assertEq(first.toBlock, 999_999);
        assertEq(nav.latestConfirmed(), 1, "a proposal does not become the latest until it is confirmed");
    }

    function test_NV10_ASnapshotDescribesOnlyBlocksAlreadyMined() public {
        vm.startPrank(publisher);
        // The current block is not finished, and a future one does not exist: both are refused. A future
        // `toBlock` would also hide every later treasury outflow from PlatformReservations until the chain got there.
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.InvalidRange.selector, uint64(999_000), uint64(1_000_000)));
        nav.propose(_input(1, 999_000, uint64(block.number)));
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.InvalidRange.selector, uint64(999_000), uint64(2_000_000)));
        nav.propose(_input(1, 999_000, 2_000_000));
        nav.propose(_input(1, 999_000, uint64(block.number) - 1));
        vm.stopPrank();
        assertEq(nav.snapshotOf(1).toBlock, block.number - 1);
    }

    // ============ NV05: confirmation, and what it closes ============

    function test_NV05_ConfirmationNeedsTheWindowAndTheMultisigAndIsFinal() public {
        vm.prank(publisher);
        uint256 id = nav.propose(_input(1, 900_000, 999_999));

        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, confirmerRole)
        );
        nav.confirm(id);

        NAVRegistry.Snapshot memory proposed = nav.snapshotOf(id);
        vm.prank(confirmer);
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.ChallengePeriodOpen.selector, proposed.challengeDeadline));
        nav.confirm(id);

        vm.warp(block.timestamp + CHALLENGE);
        vm.prank(confirmer);
        nav.confirm(id);
        assertEq(nav.latestConfirmed(), id);

        // From here it cannot be voided, confirmed again, or amended by anybody.
        address[3] memory who = [guardian, timelock, publisher];
        for (uint256 i = 0; i < who.length; i++) {
            vm.prank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(NAVRegistry.NotProposed.selector, id));
            nav.void(id);
        }
        vm.prank(confirmer);
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.NotProposed.selector, id));
        nav.confirm(id);
    }

    // ============ NV06: voiding ============

    function test_NV06_OnlyTheGuardianTheAdminOrItsProposerCanVoid() public {
        vm.prank(publisher);
        uint256 id = nav.propose(_input(1, 900_000, 999_999));
        vm.prank(stranger);
        vm.expectRevert(NAVRegistry.NotAuthorizedToVoid.selector);
        nav.void(id);
        vm.prank(guardian);
        nav.void(id);
        assertEq(uint8(nav.snapshotOf(id).status), uint8(NAVRegistry.Status.Voided));
        assertEq(nav.lastToBlock(), 0, "a voided snapshot never claimed its range");

        // The period can be published again, correctly, as a new snapshot with its own id.
        vm.prank(publisher);
        uint256 second = nav.propose(_input(2, 900_000, 999_999));
        assertEq(second, 2, "the old id stays visible; a correction is a new snapshot");
    }

    // ============ NV07: stale is not valid ============

    function test_NV06b_ASnapshotThatWasNeverProposedCannotBeVoidedOrConfirmed() public {
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.UnknownSnapshot.selector, uint256(7)));
        vm.prank(guardian);
        nav.void(7);
        vm.expectRevert(abi.encodeWithSelector(NAVRegistry.UnknownSnapshot.selector, uint256(7)));
        vm.prank(confirmer);
        nav.confirm(7);
    }

    function test_NV07_AStaleOrUnconfirmedSnapshotIsARefusalNotANumber() public {
        vm.prank(publisher);
        nav.propose(_input(1, 900_000, 999_999));
        // Proposed is not confirmed.
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        nav.latestValid(30 days);

        vm.warp(block.timestamp + CHALLENGE);
        vm.prank(confirmer);
        nav.confirm(1);
        uint256 expected = (2_500_000e18 * SCALE) / 8_000_000e18;
        assertEq(nav.backingPerPot(30 days), expected, "fresh, so it answers");

        vm.warp(block.timestamp + 30 days + 1);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        nav.latestValid(30 days);
        vm.expectRevert(NAVRegistry.NoValidSnapshot.selector);
        nav.backingPerPot(30 days);
        // A longer tolerance still reads it: staleness is the caller's question, not the registry's opinion.
        assertEq(nav.backingPerPot(60 days), expected);
    }

    // ============ NV09: the calculator and the registry agree ============

    /// @dev The shared vector the NAV calculator writes (`play402_FE/tests/nav-calculator-vectors.json`,
    /// regenerated with `WRITE_VECTORS=1`). The calculator decides what counts as backing; this contract re-does
    /// the arithmetic on what it was told. If the two ever disagree about `b`, stage 5 would mint against a
    /// number nobody computed — so they are checked against one file.
    function test_NV09_TheCalculatorsBackingIsTheOneThisContractRecords() public {
        string memory json = vm.readFile("../play402_FE/tests/nav-calculator-vectors.json");
        NAVRegistry.SnapshotInput memory input = _input(1, 900_000, 999_999);
        input.externalAssets = vm.parseJsonUint(json, ".externalAssets");
        input.externalLiabilities = vm.parseJsonUint(json, ".externalLiabilities");
        input.completeSupply = vm.parseJsonUint(json, ".completeSupply");
        input.inputsHash = vm.parseJsonBytes32(json, ".inputsHash");
        vm.prank(publisher);
        uint256 id = nav.propose(input);
        NAVRegistry.Snapshot memory snapshot = nav.snapshotOf(id);
        assertEq(snapshot.netAssets, vm.parseJsonUint(json, ".netAssets"), "A agrees");
        assertEq(snapshot.backingPerPot, vm.parseJsonUint(json, ".backingPerPot"), "and so does b");
        assertEq(snapshot.inputsHash, vm.parseJsonBytes32(json, ".inputsHash"), "bound to the evidence file");
        assertGt(vm.parseJsonUint(json, ".droppedLegCount"), 0, "the vector really does drop a $POT leg");
    }

    // ============ NV08: the backing is the arithmetic, over any figures ============

    function testFuzz_NV08_TheBackingIsAlwaysWhatTheFiguresProduce(uint128 assets, uint128 liabilities, uint128 supply)
        public
    {
        uint256 assetsIn = bound(assets, 1, type(uint128).max);
        uint256 liabilitiesIn = bound(liabilities, 0, assetsIn);
        uint256 supplyIn = bound(supply, 1, type(uint128).max);
        NAVRegistry.SnapshotInput memory input = _input(1, 900_000, 999_999);
        input.externalAssets = assetsIn;
        input.externalLiabilities = liabilitiesIn;
        input.completeSupply = supplyIn;
        vm.prank(publisher);
        uint256 id = nav.propose(input);
        NAVRegistry.Snapshot memory snapshot = nav.snapshotOf(id);
        assertEq(snapshot.netAssets, assetsIn - liabilitiesIn, "A = assets - liabilities");
        assertEq(snapshot.backingPerPot, ((assetsIn - liabilitiesIn) * SCALE) / supplyIn, "b = A / S_complete");
        // Backing can be zero — a period with nothing external behind it is a real answer, not an error.
        assertLe(snapshot.backingPerPot * supplyIn, snapshot.netAssets * SCALE, "never rounded upward");
    }
}
