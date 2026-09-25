// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {EpochManager} from "../../src/platform/EpochManager.sol";
import {PartnerDistributionManager} from "../../src/platform/PartnerDistributionManager.sol";
import {PartnerDistributionReserve} from "../../src/platform/PartnerDistributionReserve.sol";
import {PartnerDistributor} from "../../src/platform/PartnerDistributor.sol";
import {MerkleLib} from "./utils/MerkleLib.sol";

/// @dev K3-1 (P3-PARTNER-DISTRIBUTION-CONTRACT): a period's operating surplus shared with the Houses in several
/// assets — proposed, **funded**, reviewed, confirmed, claimed; the rounding remainder on its own line; and no
/// path by which anybody can take back what a confirmed root owes.
contract PartnerDistributionTest is Test {
    MockERC20 internal pot;
    MockERC20 internal usd;
    EpochManager internal epochs;
    PartnerDistributionManager internal manager;
    PartnerDistributionReserve internal reserve;
    PartnerDistributor internal distributor;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal publisher = address(0x9B);
    address internal confirmer = address(0xC0);
    address internal alice;
    uint256 internal aliceKey;
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201);

    uint256 internal constant REVIEW = 600;
    uint256 internal constant EPOCH = 1 days;

    bytes32 internal adminRole;
    bytes32 internal publisherRole;
    bytes32 internal confirmerRole;
    bytes32 internal guardianRole;

    struct Alloc {
        uint256 allocationId;
        address beneficiary;
        uint256 houseId;
        address asset;
        uint256 amount;
        uint256 trancheId;
    }

    Alloc[] internal allocs;

    function setUp() public {
        vm.warp(1_800_000_000);
        (alice, aliceKey) = makeAddrAndKey("alice");
        pot = new MockERC20("Playpot", "POT", 18);
        usd = new MockERC20("Stable", "USD", 6);
        epochs = new EpochManager(block.timestamp - 3 * EPOCH, EPOCH, 3);
        manager = new PartnerDistributionManager(timelock, guardian, epochs, REVIEW);
        reserve = manager.RESERVE();
        distributor = manager.DISTRIBUTOR();
        adminRole = manager.DEFAULT_ADMIN_ROLE();
        publisherRole = manager.PUBLISHER_ROLE();
        confirmerRole = manager.CONFIRMER_ROLE();
        guardianRole = manager.GUARDIAN_ROLE();
        vm.startPrank(timelock);
        manager.grantRole(publisherRole, publisher);
        manager.grantRole(confirmerRole, confirmer);
        vm.stopPrank();
        // The operating budget was committed into the reserve beforehand; this card draws on what is there.
        pot.mint(address(reserve), 1_000_000 ether);
        usd.mint(address(reserve), 500_000e6);
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deployManager(address timelock_, address guardian_, EpochManager epochs_, uint256 review)
        external
        returns (PartnerDistributionManager)
    {
        return new PartnerDistributionManager(timelock_, guardian_, epochs_, review);
    }

    function deployReserve(address manager_) external returns (PartnerDistributionReserve) {
        return new PartnerDistributionReserve(manager_);
    }

    function deployDistributor(PartnerDistributionManager manager_) external returns (PartnerDistributor) {
        return new PartnerDistributor(manager_);
    }

    // ============ the tree ============

    /// @dev Computed here rather than read from the contract, for two reasons: an external call between a
    /// `vm.prank` and its target consumes the prank (the forge 1.8 trap), and a test that re-derives the leaf
    /// independently checks the contract's formula instead of trusting it. PD00 ties the two together.
    function _leaf(Alloc memory a) internal view returns (bytes32) {
        return keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(
                        block.chainid,
                        address(distributor),
                        uint256(1),
                        a.allocationId,
                        a.beneficiary,
                        a.houseId,
                        a.asset,
                        a.amount,
                        a.trancheId
                    )
                )
            )
        );
    }

    function test_PD00_TheTestsLeafAndTheContractsLeafAreTheSameBytes() public view {
        Alloc memory a = Alloc(7, alice, 3, address(pot), 42 ether, 2);
        assertEq(
            _leaf(a),
            distributor.leafHash(1, a.allocationId, a.beneficiary, a.houseId, a.asset, a.amount, a.trancheId),
            "the tree these tests build is the one the distributor verifies"
        );
    }

    function _root() internal view returns (bytes32) {
        return _rootFor(1);
    }

    function _rootFor(uint256 rootId) internal view returns (bytes32 root) {
        (root,) = MerkleLib.build(_leavesFor(rootId), 0);
    }

    function _proof(uint256 index) internal view returns (bytes32[] memory proof) {
        return _proofFor(1, index);
    }

    /// @dev Three allocations: alice and bob in POT, carol in USD — one root, two assets.
    function _threeAllocations() internal {
        delete allocs;
        allocs.push(Alloc(1, alice, 1, address(pot), 600 ether, 0));
        allocs.push(Alloc(2, bob, 2, address(pot), 399 ether, 0));
        allocs.push(Alloc(3, carol, 3, address(usd), 250e6, 0));
    }

    function _input(uint256 expectedRootId, uint64 epochId)
        internal
        view
        returns (PartnerDistributionManager.RootInput memory input)
    {
        address[] memory assets = new address[](2);
        assets[0] = address(pot);
        assets[1] = address(usd);
        uint256[] memory declared = new uint256[](2);
        declared[0] = 1_000 ether;
        declared[1] = 251e6;
        uint256[] memory leafTotals = new uint256[](2);
        leafTotals[0] = 999 ether;
        leafTotals[1] = 250e6;
        uint256[] memory remainders = new uint256[](2);
        remainders[0] = 1 ether;
        remainders[1] = 1e6;
        input = PartnerDistributionManager.RootInput({
            expectedRootId: expectedRootId,
            epochId: epochId,
            merkleRoot: _rootFor(expectedRootId),
            snapshotHash: keccak256("snapshot-v1"),
            calculationVersion: keccak256("distribution-engine-v1"),
            rightsVersion: keccak256("rights-v1"),
            eligibilityVersion: keccak256("eligibility-v1"),
            leafCount: allocs.length,
            scheduleId: 1,
            assets: assets,
            declaredTotals: declared,
            leafTotals: leafTotals,
            remainders: remainders
        });
    }

    function _proposeAndFund() internal returns (uint256 rootId) {
        _threeAllocations();
        vm.startPrank(publisher);
        rootId = manager.propose(_input(1, 1));
        manager.fund(rootId);
        vm.stopPrank();
    }

    function _confirm(uint256 rootId) internal {
        vm.warp(block.timestamp + REVIEW);
        vm.prank(confirmer);
        manager.confirm(rootId);
    }

    function _checkCover() internal view {
        assertGe(pot.balanceOf(address(distributor)), distributor.liability(address(pot)), "POT cover");
        assertGe(usd.balanceOf(address(distributor)), distributor.liability(address(usd)), "USD cover");
    }

    // ============ PD01: what the constructor builds ============

    function test_PD01_TheConstructorBuildsItsOwnReserveAndDistributor() public {
        assertEq(address(reserve.MANAGER()), address(manager), "the reserve answers to this manager only");
        assertEq(address(distributor.MANAGER()), address(manager), "and so does the distributor");
        assertEq(manager.scheduleCount(), 1, "one schedule exists from the start");
        assertEq(manager.scheduleOf(1).length, 1, "and it is a single tranche");
        assertEq(manager.scheduleOf(1)[0], 0, "claimable the moment the root is confirmed");
        assertTrue(manager.hasRole(adminRole, timelock) && manager.hasRole(guardianRole, guardian), "roles");
        assertFalse(manager.hasRole(adminRole, address(this)), "the deployer keeps nothing");

        vm.expectRevert(PartnerDistributionManager.ZeroAddress.selector);
        this.deployManager(address(0), guardian, epochs, REVIEW);
        vm.expectRevert(PartnerDistributionManager.ZeroAddress.selector);
        this.deployManager(timelock, address(0), epochs, REVIEW);
        vm.expectRevert(PartnerDistributionManager.ZeroAddress.selector);
        this.deployManager(timelock, guardian, EpochManager(address(0)), REVIEW);
        vm.expectRevert(PartnerDistributionManager.InvalidConfig.selector);
        this.deployManager(timelock, guardian, epochs, 0);
        vm.expectRevert(PartnerDistributionReserve.ZeroAddress.selector);
        this.deployReserve(address(0));
    }

    // ============ PD02: a root that does not add up never reaches storage ============

    function test_PD02_EveryLineMustAddUpAndEveryFieldMustBeThere() public {
        _threeAllocations();
        vm.startPrank(publisher);
        PartnerDistributionManager.RootInput memory input = _input(1, 1);

        input.expectedRootId = 2;
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.InvalidRootId.selector, uint256(1)));
        manager.propose(input);
        input.expectedRootId = 1;

        input.merkleRoot = bytes32(0);
        vm.expectRevert(PartnerDistributionManager.InvalidRoot.selector);
        manager.propose(input);
        input.merkleRoot = _root();

        input.epochId = uint64(epochs.currentEpoch());
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.EpochNotClosed.selector, input.epochId));
        manager.propose(input);
        input.epochId = 1;

        input.scheduleId = 9;
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownSchedule.selector, uint256(9)));
        manager.propose(input);
        input.scheduleId = 1;

        // The line that does not add up: one wei out is one wei too many.
        input.remainders[0] = 1 ether + 1;
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.remainders[0] = 1 ether;

        input.assets[1] = address(pot);
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.assets[1] = address(usd);

        input.assets[1] = address(0);
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.assets[1] = address(usd);

        // Three lists that must be the same length: a short one would leave a line unaccounted for.
        uint256[] memory short = new uint256[](1);
        short[0] = 1 ether;
        uint256[] memory keptLeafTotals = input.leafTotals;
        input.leafTotals = short;
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.leafTotals = keptLeafTotals;

        // A line worth nothing is refused: it would also slip past the repeated-asset check, which reads a
        // written line by its non-zero declared total. (Found by mutation.)
        uint256 keptDeclared = input.declaredTotals[1];
        uint256 keptLeaf = input.leafTotals[1];
        uint256 keptRemainder = input.remainders[1];
        input.declaredTotals[1] = 0;
        input.leafTotals[1] = 0;
        input.remainders[1] = 0;
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.declaredTotals[1] = keptDeclared;
        input.leafTotals[1] = keptLeaf;
        input.remainders[1] = keptRemainder;

        address[] memory noAssets = new address[](0);
        address[] memory keptAssets = input.assets;
        input.assets = noAssets;
        vm.expectRevert(PartnerDistributionManager.InvalidLines.selector);
        manager.propose(input);
        input.assets = keptAssets;

        uint256 rootId = manager.propose(input);
        assertEq(rootId, 1);
        vm.stopPrank();

        PartnerDistributionManager.Root memory root = manager.rootOf(rootId);
        assertEq(uint8(root.status), uint8(PartnerDistributionManager.Status.Proposed));
        assertEq(root.chainId, block.chainid, "the chain is recorded at proposal");
        assertEq(root.assetTotalsHash, keccak256(abi.encode(input.assets, input.leafTotals, input.remainders)));
        assertEq(manager.lineOf(rootId, address(pot)).remainder, 1 ether, "the remainder is its own figure");
        assertEq(manager.rootOfEpoch(1), rootId, "the epoch is taken");
        address[] memory listed = manager.assetsOf(rootId);
        assertEq(listed.length, 2, "both assets are listed on the root");
        assertEq(listed[0], address(pot));
        assertEq(listed[1], address(usd));

        // One live root per epoch.
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.DuplicateEpoch.selector, rootId));
        manager.propose(_input(2, 1));
    }

    // ============ PD03: funding pays the leaves and leaves the remainder behind ============

    function test_PD03_FundingPaysTheLeafTotalsAndNamesTheRemainder() public {
        uint256 potBefore = pot.balanceOf(address(reserve));
        uint256 usdBefore = usd.balanceOf(address(reserve));
        uint256 rootId = _proposeAndFund();

        assertEq(pot.balanceOf(address(distributor)), 999 ether, "only the leaf total was paid");
        assertEq(usd.balanceOf(address(distributor)), 250e6, "and only the leaf total of the other asset");
        assertEq(pot.balanceOf(address(reserve)), potBefore - 999 ether, "the remainder stayed in the reserve");
        assertEq(usd.balanceOf(address(reserve)), usdBefore - 250e6);
        assertEq(distributor.funded(rootId, address(pot)), 999 ether);
        assertEq(distributor.funded(rootId, address(usd)), 250e6);
        assertEq(distributor.liability(address(pot)), 999 ether);
        assertEq(reserve.heldOf(IERC20(address(pot))), potBefore - 999 ether, "the reserve reports what it holds");
        assertEq(reserve.heldOf(IERC20(address(usd))), usdBefore - 250e6);

        PartnerDistributionManager.Root memory root = manager.rootOf(rootId);
        assertEq(uint8(root.status), uint8(PartnerDistributionManager.Status.Funded));
        assertEq(root.reviewDeadline, uint64(block.timestamp + REVIEW), "the review window opens at funding");
        _checkCover();

        // Funded once.
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.NotProposed.selector, rootId));
        manager.fund(rootId);
    }

    // ============ PD04: a void gives every wei back ============

    function test_PD04_VoidingAFundedRootReturnsEveryWei() public {
        uint256 potBefore = pot.balanceOf(address(reserve));
        uint256 usdBefore = usd.balanceOf(address(reserve));
        uint256 rootId = _proposeAndFund();

        address[3] memory wrong = [bob, carol, address(this)];
        for (uint256 i = 0; i < wrong.length; i++) {
            vm.prank(wrong[i]);
            vm.expectRevert(PartnerDistributionManager.NotAuthorizedToVoid.selector);
            manager.void(rootId);
        }
        vm.prank(guardian);
        manager.void(rootId);

        assertEq(uint8(manager.rootOf(rootId).status), uint8(PartnerDistributionManager.Status.Voided));
        assertEq(pot.balanceOf(address(reserve)), potBefore, "the reserve is whole again");
        assertEq(usd.balanceOf(address(reserve)), usdBefore);
        assertEq(pot.balanceOf(address(distributor)), 0, "and the distributor holds nothing of it");
        assertEq(distributor.funded(rootId, address(pot)), 0);
        assertEq(distributor.liability(address(pot)), 0);
        assertEq(manager.rootOfEpoch(1), 0, "the epoch is free again");

        // And the period can be proposed again.
        vm.prank(publisher);
        uint256 second = manager.propose(_input(2, 1));
        assertEq(second, 2);
    }

    // ============ PD05: confirmation is the point of no return ============

    function test_PD05_ConfirmationNeedsTheReviewWindowAndTheMultisig() public {
        uint256 rootId = _proposeAndFund();
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, bob, confirmerRole)
        );
        manager.confirm(rootId);

        PartnerDistributionManager.Root memory root = manager.rootOf(rootId);
        vm.prank(confirmer);
        vm.expectRevert(
            abi.encodeWithSelector(PartnerDistributionManager.ReviewPeriodOpen.selector, root.reviewDeadline)
        );
        manager.confirm(rootId);

        _confirm(rootId);
        assertEq(uint8(manager.rootOf(rootId).status), uint8(PartnerDistributionManager.Status.Confirmed));

        // From here nobody can void it, not the guardian and not the Timelock.
        address[2] memory who = [guardian, timelock];
        for (uint256 i = 0; i < who.length; i++) {
            vm.prank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.NotVoidable.selector, rootId));
            manager.void(rootId);
        }
        vm.prank(confirmer);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.NotFunded.selector, rootId));
        manager.confirm(rootId);
    }

    // ============ PD06 + PD07: claims, in two assets, once each ============

    function test_PD06_EachBeneficiaryClaimsItsOwnLeafOnce() public {
        uint256 rootId = _proposeAndFund();

        // Not before the confirmation.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.RootNotClaimable.selector, rootId));
        distributor.claim(rootId, 1, 1, address(pot), 600 ether, 0, _proof(0));

        _confirm(rootId);

        vm.prank(alice);
        distributor.claim(rootId, 1, 1, address(pot), 600 ether, 0, _proof(0));
        assertEq(pot.balanceOf(alice), 600 ether, "alice took her own line");
        assertTrue(distributor.isClaimed(rootId, 0, 1));

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(PartnerDistributor.AlreadyClaimed.selector, rootId, uint256(0), uint256(1))
        );
        distributor.claim(rootId, 1, 1, address(pot), 600 ether, 0, _proof(0));

        // Somebody else's leaf, with that leaf's own proof, is still not theirs: the beneficiary is in the leaf.
        vm.prank(bob);
        vm.expectRevert(PartnerDistributor.InvalidProof.selector);
        distributor.claim(rootId, 1, 1, address(pot), 600 ether, 0, _proof(0));

        // A changed amount or asset is a different leaf.
        vm.prank(bob);
        vm.expectRevert(PartnerDistributor.InvalidProof.selector);
        distributor.claim(rootId, 2, 2, address(pot), 400 ether, 0, _proof(1));
        vm.prank(bob);
        vm.expectRevert(PartnerDistributor.InvalidProof.selector);
        distributor.claim(rootId, 2, 2, address(usd), 399 ether, 0, _proof(1));

        vm.prank(bob);
        distributor.claim(rootId, 2, 2, address(pot), 399 ether, 0, _proof(1));
        vm.prank(carol);
        distributor.claim(rootId, 3, 3, address(usd), 250e6, 0, _proof(2));

        assertEq(usd.balanceOf(carol), 250e6, "the second asset paid its own line");
        assertEq(distributor.claimed(rootId, address(pot)), 999 ether, "POT is fully claimed");
        assertEq(distributor.outstanding(rootId, address(pot)), 0);
        assertEq(distributor.outstanding(rootId, address(usd)), 0);
        assertEq(pot.balanceOf(address(distributor)), 0, "and nothing is left over");
        assertEq(usd.balanceOf(address(distributor)), 0);
        _checkCover();
    }

    // ============ PD08: a delegated claim names its own recipient ============

    /// @dev A memory struct assigned to another name is the **same** struct, not a copy — so each variant here
    /// is built fresh. Getting that wrong made this test mutate the authorisation it was about to use.
    function _auth(uint256 rootId, address recipient, uint256 nonce, uint256 deadline)
        internal
        pure
        returns (PartnerDistributor.ClaimAuthorization memory)
    {
        return PartnerDistributor.ClaimAuthorization({
            rootId: rootId,
            allocationId: 1,
            beneficiary: address(0),
            houseId: 1,
            asset: address(0),
            amount: 600 ether,
            trancheId: 0,
            recipient: recipient,
            nonce: nonce,
            deadline: deadline
        });
    }

    function test_PD08_ADelegatedClaimBindsRecipientNonceAndDeadline() public {
        uint256 rootId = _proposeAndFund();
        _confirm(rootId);
        uint256 deadline = block.timestamp + 1 days;

        PartnerDistributor.ClaimAuthorization memory auth = _auth(rootId, carol, 0, deadline);
        auth.beneficiary = alice;
        auth.asset = address(pot);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, distributor.hashAuthorization(auth));
        bytes memory signature = abi.encodePacked(r, s, v);
        bytes32[] memory proof = _proof(0);

        PartnerDistributor.ClaimAuthorization memory wrongRecipient = _auth(rootId, bob, 0, deadline);
        wrongRecipient.beneficiary = alice;
        wrongRecipient.asset = address(pot);
        vm.prank(bob);
        vm.expectRevert(PartnerDistributor.InvalidSignature.selector);
        distributor.claimFor(wrongRecipient, signature, proof);

        PartnerDistributor.ClaimAuthorization memory wrongNonce = _auth(rootId, carol, 1, deadline);
        wrongNonce.beneficiary = alice;
        wrongNonce.asset = address(pot);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.InvalidNonce.selector, uint256(0)));
        distributor.claimFor(wrongNonce, signature, proof);

        PartnerDistributor.ClaimAuthorization memory expired = _auth(rootId, carol, 0, block.timestamp - 1);
        expired.beneficiary = alice;
        expired.asset = address(pot);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.ExpiredAuthorization.selector, block.timestamp - 1));
        distributor.claimFor(expired, signature, proof);

        vm.prank(bob);
        distributor.claimFor(auth, signature, proof);
        assertEq(pot.balanceOf(carol), 600 ether, "the payment went where the signature said");
        assertEq(pot.balanceOf(bob), 0, "and not to the relayer");
        assertEq(distributor.nonces(alice), 1, "the authorisation cannot be replayed");

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.InvalidNonce.selector, uint256(1)));
        distributor.claimFor(auth, signature, proof);
    }

    // ============ PD09: nothing can take a confirmed root's assets back ============

    function test_PD09_NoRoleCanTakeBackWhatAConfirmedRootOwes() public {
        uint256 rootId = _proposeAndFund();
        _confirm(rootId);

        address[3] memory who = [timelock, guardian, publisher];
        for (uint256 i = 0; i < who.length; i++) {
            vm.startPrank(who[i]);
            vm.expectRevert(PartnerDistributionReserve.NotManager.selector);
            reserve.release(IERC20(address(pot)), who[i], 1);
            vm.expectRevert(PartnerDistributor.NotManager.selector);
            distributor.fund(rootId, IERC20(address(pot)), 1);
            vm.expectRevert(PartnerDistributor.NotManager.selector);
            distributor.refund(rootId, IERC20(address(pot)), who[i]);
            vm.stopPrank();
        }
        // A year later, an unclaimed allocation is still exactly as owed as it was.
        vm.warp(block.timestamp + 365 days);
        assertEq(distributor.outstanding(rootId, address(pot)), 999 ether, "nothing expired");
        vm.prank(alice);
        distributor.claim(rootId, 1, 1, address(pot), 600 ether, 0, _proof(0));
        assertEq(pot.balanceOf(alice), 600 ether, "and it is still claimable");
    }

    // ============ PD10: tranches mature on their own clock ============

    function test_PD10_ATrancheCannotBeTakenBeforeItMatures() public {
        uint64[] memory delays = new uint64[](3);
        delays[0] = 0;
        delays[1] = 30 days;
        delays[2] = 60 days;
        vm.prank(timelock);
        uint256 scheduleId = manager.registerSchedule(delays);

        delete allocs;
        allocs.push(Alloc(1, alice, 1, address(pot), 500 ether, 0));
        allocs.push(Alloc(1, alice, 1, address(pot), 499 ether, 1));
        allocs.push(Alloc(3, carol, 3, address(usd), 250e6, 0));

        PartnerDistributionManager.RootInput memory input = _input(1, 1);
        input.scheduleId = scheduleId;
        vm.startPrank(publisher);
        uint256 rootId = manager.propose(input);
        manager.fund(rootId);
        vm.stopPrank();
        _confirm(rootId);

        // The same allocationId in two tranches: two bitmaps, and only the first is open.
        vm.prank(alice);
        distributor.claim(rootId, 1, 1, address(pot), 500 ether, 0, _proof(0));
        uint256 unlockAt = manager.trancheUnlockTime(rootId, 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.TrancheLocked.selector, unlockAt));
        distributor.claim(rootId, 1, 1, address(pot), 499 ether, 1, _proof(1));

        vm.warp(unlockAt);
        vm.prank(alice);
        distributor.claim(rootId, 1, 1, address(pot), 499 ether, 1, _proof(1));
        assertEq(pot.balanceOf(alice), 999 ether, "both tranches, in their own time");
        assertTrue(distributor.isClaimed(rootId, 0, 1) && distributor.isClaimed(rootId, 1, 1));
        _checkCover();
    }

    // ============ PD11: the distributor refuses funding it does not hold ============

    function test_PD11_TheDistributorRefusesToRecordWhatItDoesNotHold() public {
        PartnerDistributionManager lone = this.deployManager(timelock, guardian, epochs, REVIEW);
        PartnerDistributor bare = lone.DISTRIBUTOR();
        // Reached directly: through the manager the amount always arrives first, so this is the last guard.
        vm.prank(address(lone));
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.InsufficientFunding.selector, uint256(1), uint256(0)));
        bare.fund(1, IERC20(address(pot)), 1);
    }

    /// @dev How many movements of `topic` the recorded logs hold, asserting each one names `asset`. A guard
    /// that skips a zero leaves every balance and every counter identical, so the log is the only witness.
    function _movements(bytes32 topic, address asset) internal returns (uint256 found) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == topic) {
                found++;
                assertEq(address(uint160(uint256(logs[i].topics[2]))), asset, "the movement names the wrong asset");
            }
        }
    }

    // ============ PD15: a schedule is a strictly increasing list of delays ============

    function test_PD15_AScheduleIsStrictlyIncreasingAndIsAskedForByAnIdThatExists() public {
        uint64[] memory nothing = new uint64[](0);
        vm.prank(timelock);
        vm.expectRevert(PartnerDistributionManager.InvalidSchedule.selector);
        manager.registerSchedule(nothing);

        // Two tranches unlocking at the same moment are one tranche with a confusing name.
        uint64[] memory flat = new uint64[](2);
        flat[0] = 30 days;
        flat[1] = 30 days;
        vm.prank(timelock);
        vm.expectRevert(PartnerDistributionManager.InvalidSchedule.selector);
        manager.registerSchedule(flat);

        uint64[] memory delays = new uint64[](3);
        delays[0] = 0;
        delays[1] = 60 days;
        delays[2] = 30 days;
        vm.prank(timelock);
        vm.expectRevert(PartnerDistributionManager.InvalidSchedule.selector);
        manager.registerSchedule(delays);

        assertEq(manager.scheduleCount(), 1, "not one refused schedule took an id");

        delays[2] = 90 days;
        vm.prank(timelock);
        uint256 id = manager.registerSchedule(delays);
        assertEq(id, 2, "and the first one that is in order takes the next id");
        assertEq(manager.scheduleOf(id).length, 3);
        assertEq(manager.scheduleOf(id)[2], 90 days);

        // An id nobody registered is refused rather than answered with an empty schedule, which would read
        // as "one tranche, claimable the moment the root is confirmed".
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownSchedule.selector, uint256(0)));
        manager.scheduleOf(0);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownSchedule.selector, uint256(3)));
        manager.scheduleOf(3);
    }

    // ============ PD16: when a tranche unlocks, and for which roots the question has an answer ============

    function test_PD16_ATrancheHasAnUnlockTimeOnlyOnceTheRootIsConfirmed() public {
        // A root that was never proposed: the question has no answer, and the answer is not zero.
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.RootNotConfirmed.selector, uint256(99)));
        manager.trancheUnlockTime(99, 0);

        _threeAllocations();
        vm.prank(publisher);
        uint256 rootId = manager.propose(_input(1, 1));
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.RootNotConfirmed.selector, rootId));
        manager.trancheUnlockTime(rootId, 0);

        // Funded is not confirmed. The assets are here, but the multisig has not decided, and a claim clock
        // started at funding would run down during the review window it exists to protect.
        vm.prank(publisher);
        manager.fund(rootId);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.RootNotConfirmed.selector, rootId));
        manager.trancheUnlockTime(rootId, 0);

        _confirm(rootId);
        assertEq(
            manager.trancheUnlockTime(rootId, 0),
            manager.rootOf(rootId).confirmedAt,
            "the clock starts at the confirmation, not at the funding"
        );

        // Schedule 1 is a single tranche, so there is no second one to ask about.
        vm.expectRevert(PartnerDistributionManager.InvalidTranche.selector);
        manager.trancheUnlockTime(rootId, 1);

        // And a root that was dropped never acquires one, however far it had got.
        vm.prank(publisher);
        uint256 dropped = manager.propose(_input(2, 2));
        vm.prank(publisher);
        manager.fund(dropped);
        vm.prank(guardian);
        manager.void(dropped);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.RootNotConfirmed.selector, dropped));
        manager.trancheUnlockTime(dropped, 0);
    }

    // ============ PD17: the fields that say which calculation this root is ============

    /// @dev Without these a confirmed root cannot be tied back to the figures it was computed from, which is
    /// the whole reason they are in the root rather than in a document beside it.
    function test_PD17_ARootWithoutItsSnapshotOrItsCalculationVersionIsRefused() public {
        _threeAllocations();
        PartnerDistributionManager.RootInput memory input = _input(1, 1);

        input.snapshotHash = bytes32(0);
        vm.prank(publisher);
        vm.expectRevert(PartnerDistributionManager.InvalidRoot.selector);
        manager.propose(input);
        input.snapshotHash = keccak256("snapshot-v1");

        input.calculationVersion = bytes32(0);
        vm.prank(publisher);
        vm.expectRevert(PartnerDistributionManager.InvalidRoot.selector);
        manager.propose(input);
        input.calculationVersion = keccak256("distribution-engine-v1");

        // A tree with no leaves in it is not a distribution.
        input.leafCount = 0;
        vm.prank(publisher);
        vm.expectRevert(PartnerDistributionManager.InvalidRoot.selector);
        manager.propose(input);
        input.leafCount = allocs.length;

        vm.prank(publisher);
        uint256 rootId = manager.propose(input);
        assertEq(manager.rootCount(), 1, "not one refused proposal took a root id");
        assertEq(manager.rootOf(rootId).snapshotHash, keccak256("snapshot-v1"));
        assertEq(manager.rootOf(rootId).calculationVersion, keccak256("distribution-engine-v1"));
    }

    // ============ PD18: a root that was never proposed ============

    function test_PD18_EveryStepRefusesARootThatWasNeverProposed() public {
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownRoot.selector, uint256(99)));
        manager.rootOf(99);

        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownRoot.selector, uint256(99)));
        manager.fund(99);

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownRoot.selector, uint256(99)));
        manager.void(99);

        vm.prank(confirmer);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributionManager.UnknownRoot.selector, uint256(99)));
        manager.confirm(99);

        // The two list views answer with a blank instead; the root's own status is what says whether there
        // is anything to read, and an epoch with no root says zero rather than pointing at one.
        assertEq(manager.assetsOf(99).length, 0);
        assertEq(manager.lineOf(99, address(pot)).declaredTotal, 0);
        assertEq(manager.rootOfEpoch(9), 0);
    }

    // ============ PD19: the distributor refuses a deployment with no manager, and a payment to nobody ============

    function test_PD19_NoManagerAndNoRecipientAreBothRefused() public {
        vm.expectRevert(PartnerDistributor.ZeroAddress.selector);
        this.deployDistributor(PartnerDistributionManager(address(0)));

        uint256 rootId = _proposeAndFund();
        _confirm(rootId);

        // The recipient is checked before the deadline, the nonce and the signature. This authorisation is
        // wrong in all four ways and reports the recipient: a claim paid to address(0) is burnt with the
        // allocation still marked taken, so it must be refused before any work is done on it.
        PartnerDistributor.ClaimAuthorization memory toNobody = _auth(rootId, address(0), 7, block.timestamp - 1);
        toNobody.beneficiary = alice;
        toNobody.asset = address(pot);
        vm.prank(bob);
        vm.expectRevert(PartnerDistributor.ZeroAddress.selector);
        distributor.claimFor(toNobody, hex"", _proof(0));

        assertFalse(distributor.isClaimed(rootId, 0, 1), "and the allocation is untouched");
        assertEq(distributor.nonces(alice), 0, "the nonce did not move either");
    }

    // ============ PD20: an asset a root names but owes nothing of ============

    /// @dev A line can be all remainder: the asset is part of the root and none of it is owed to anybody.
    /// Funding moves none of it, so voiding gives none of it back — and says nothing about it, because a
    /// refund of zero in the log reads as a movement that never happened.
    function test_PD20_AnAssetWithNothingOwedIsNeitherFundedNorRefunded() public {
        delete allocs;
        allocs.push(Alloc(1, alice, 1, address(pot), 600 ether, 0));
        allocs.push(Alloc(2, bob, 2, address(pot), 399 ether, 0));

        PartnerDistributionManager.RootInput memory input = _input(1, 1);
        input.declaredTotals[1] = 251e6;
        input.leafTotals[1] = 0;
        input.remainders[1] = 251e6;

        uint256 reserveUsd = usd.balanceOf(address(reserve));
        vm.startPrank(publisher);
        uint256 rootId = manager.propose(input);
        vm.recordLogs();
        manager.fund(rootId);
        vm.stopPrank();

        // Funding walks past it rather than moving zero of it: a funding of nothing in the log reads as a
        // movement that never happened, and every figure below stays identical either way.
        assertEq(_movements(PartnerDistributor.RootFunded.selector, address(pot)), 1, "one asset was funded");
        assertEq(distributor.funded(rootId, address(usd)), 0, "nothing of it was moved");
        assertEq(usd.balanceOf(address(distributor)), 0);
        assertEq(usd.balanceOf(address(reserve)), reserveUsd, "it never left the reserve");
        assertEq(manager.lineOf(rootId, address(usd)).remainder, 251e6, "and it is named as remainder in full");
        assertEq(distributor.funded(rootId, address(pot)), 999 ether, "the asset that is owed was funded");

        vm.recordLogs();
        vm.prank(guardian);
        manager.void(rootId);
        assertEq(_movements(PartnerDistributor.RootRefunded.selector, address(pot)), 1, "one asset came back");
        assertEq(pot.balanceOf(address(reserve)), 1_000_000 ether, "every wei of POT is back");
        assertEq(usd.balanceOf(address(reserve)), reserveUsd);
        assertEq(distributor.liability(address(pot)), 0, "and the distributor owes nothing for it");
    }

    // ============ PD13: the engine and the contract agree, byte for byte ============

    /// @dev The shared vector the Distribution Engine writes (`play402_FE/tests/distribution-engine-vectors.json`,
    /// regenerated with `WRITE_VECTORS=1`). One file, two implementations: if either side's leaf or tree ever
    /// changes, this fails rather than a root quietly becoming unclaimable.
    function test_PD13_TheEnginesLeavesAndRootAreTheOnesThisContractVerifies() public {
        string memory json = vm.readFile("../play402_FE/tests/distribution-engine-vectors.json");
        vectorChainId = vm.parseJsonUint(json, ".chainId");
        vectorDistributor = vm.parseJsonAddress(json, ".distributor");
        vectorRootId = vm.parseJsonUint(json, ".rootId");
        uint256 count = vm.parseJsonUint(json, ".leafCount");
        assertGt(count, 0, "the vector has leaves");
        bytes32[] memory leaves = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            leaves[i] = _vectorLeaf(json, i);
        }
        assertEq(MerkleLib.rootOf(leaves), vm.parseJsonBytes32(json, ".root"), "the two trees agree");
        uint256 lineCount = vm.parseJsonUint(json, ".lineCount");
        assertGt(lineCount, 0, "the vector has asset lines");
        for (uint256 i = 0; i < lineCount; i++) {
            _checkVectorLine(json, i);
        }
    }

    /// @dev The vector's header, held in storage rather than on the stack: a nine-field leaf call plus the json
    /// paths does not fit in one frame otherwise.
    uint256 internal vectorChainId;
    address internal vectorDistributor;
    uint256 internal vectorRootId;

    function _vectorAlloc(string memory json, uint256 index) internal view returns (Alloc memory a) {
        string memory at = string.concat(".allocations[", vm.toString(index), "]");
        a.allocationId = vm.parseJsonUint(json, string.concat(at, ".allocationId"));
        a.beneficiary = vm.parseJsonAddress(json, string.concat(at, ".beneficiary"));
        a.houseId = vm.parseJsonUint(json, string.concat(at, ".houseId"));
        a.asset = vm.parseJsonAddress(json, string.concat(at, ".asset"));
        a.amount = vm.parseJsonUint(json, string.concat(at, ".amount"));
        a.trancheId = vm.parseJsonUint(json, string.concat(at, ".trancheId"));
    }

    function _vectorLeaf(string memory json, uint256 index) internal view returns (bytes32 computed) {
        computed = _hashAlloc(_vectorAlloc(json, index));
        string memory at = string.concat(".allocations[", vm.toString(index), "]");
        assertEq(computed, vm.parseJsonBytes32(json, string.concat(at, ".leaf")), "the engine's leaf is this leaf");
    }

    function _hashAlloc(Alloc memory a) internal view returns (bytes32) {
        return distributor.leafHashFor(
            vectorChainId,
            vectorDistributor,
            vectorRootId,
            a.allocationId,
            a.beneficiary,
            a.houseId,
            a.asset,
            a.amount,
            a.trancheId
        );
    }

    function _checkVectorLine(string memory json, uint256 index) internal view {
        string memory at = string.concat(".lines[", vm.toString(index), "]");
        assertEq(
            vm.parseJsonUint(json, string.concat(at, ".declaredTotal")),
            vm.parseJsonUint(json, string.concat(at, ".leafTotal"))
                + vm.parseJsonUint(json, string.concat(at, ".remainder")),
            "declared == leafTotal + remainder"
        );
    }

    // ============ PD14: a root that claims more than it was funded stops at what it holds ============

    /// @dev `propose` cannot see the leaves, so it cannot know whether a tree adds up to the `leafTotal` its
    /// publisher declared. The cap in the distributor is what stands between an over-declared tree and **another
    /// root's** money, since one distributor holds them all. Found by mutation: removing the cap left every
    /// other test green.
    function test_PD14_ATreeThatOutgrowsItsFundingCannotReachAnotherRootsMoney() public {
        // Root 1 is honest and confirmed, with its assets sitting in the distributor.
        uint256 honest = _proposeAndFund();
        _confirm(honest);

        // Root 2's leaves are worth 999 POT, but it declares — and is therefore funded — only 500.
        delete allocs;
        allocs.push(Alloc(1, alice, 1, address(pot), 600 ether, 0));
        allocs.push(Alloc(2, bob, 2, address(pot), 399 ether, 0));
        allocs.push(Alloc(3, carol, 3, address(usd), 250e6, 0));
        PartnerDistributionManager.RootInput memory input = _input(2, 2);
        input.declaredTotals[0] = 700 ether;
        input.leafTotals[0] = 700 ether;
        input.remainders[0] = 0;
        vm.startPrank(publisher);
        uint256 greedy = manager.propose(input);
        manager.fund(greedy);
        vm.stopPrank();
        _confirm(greedy);
        assertEq(distributor.funded(greedy, address(pot)), 700 ether, "funded only what it declared");

        // The leaves of root 2 are the same shape as root 1's, but the root id is inside every leaf, so these
        // proofs belong to root 2 alone. Alice's 600 fits inside the 700 it was funded.
        vm.prank(alice);
        distributor.claim(greedy, 1, 1, address(pot), 600 ether, 0, _proofFor(2, 0));
        // Bob's 399 would take root 2 to 999, past its funding and into root 1's assets. It stops here.
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PartnerDistributor.RootFundsExceeded.selector, greedy));
        distributor.claim(greedy, 2, 2, address(pot), 399 ether, 0, _proofFor(2, 1));

        // Root 1 is untouched and still pays its own people in full.
        assertEq(distributor.outstanding(honest, address(pot)), 999 ether, "the honest root is whole");
        vm.prank(alice);
        distributor.claim(honest, 1, 1, address(pot), 600 ether, 0, _proof(0));
        vm.prank(bob);
        distributor.claim(honest, 2, 2, address(pot), 399 ether, 0, _proof(1));
        assertEq(distributor.outstanding(honest, address(pot)), 0, "in full");
        _checkCover();
    }

    /// @dev The same tree, hashed for another root id: the root id is inside every leaf.
    function _leafFor(uint256 rootId, Alloc memory a) internal view returns (bytes32) {
        return keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(
                        block.chainid,
                        address(distributor),
                        rootId,
                        a.allocationId,
                        a.beneficiary,
                        a.houseId,
                        a.asset,
                        a.amount,
                        a.trancheId
                    )
                )
            )
        );
    }

    function _leavesFor(uint256 rootId) internal view returns (bytes32[] memory out) {
        out = new bytes32[](allocs.length);
        for (uint256 i = 0; i < allocs.length; i++) {
            out[i] = _leafFor(rootId, allocs[i]);
        }
    }

    function _proofFor(uint256 rootId, uint256 index) internal view returns (bytes32[] memory proof) {
        (, proof) = MerkleLib.build(_leavesFor(rootId), index);
    }

    // ============ PD12: the invariants over a random sequence ============

    function testFuzz_PD12_TheBooksHoldOverAnyOrderOfClaims(uint256 seed, uint8 steps) public {
        uint256 rootId = _proposeAndFund();
        _confirm(rootId);
        address[3] memory who = [alice, bob, carol];
        uint256[3] memory amounts = [uint256(600 ether), 399 ether, 250e6];
        address[3] memory assets = [address(pot), address(pot), address(usd)];
        uint256 count = bound(steps, 1, 12);
        for (uint256 i = 0; i < count; i++) {
            uint256 pick = uint256(keccak256(abi.encode(seed, i))) % 3;
            vm.prank(who[pick]);
            try distributor.claim(rootId, pick + 1, pick + 1, assets[pick], amounts[pick], 0, _proof(pick)) {} catch {}
            assertEq(
                distributor.claimed(rootId, address(pot)) + distributor.outstanding(rootId, address(pot)),
                distributor.funded(rootId, address(pot)),
                "claimed + outstanding == funded"
            );
            assertEq(
                distributor.claimed(rootId, address(usd)) + distributor.outstanding(rootId, address(usd)),
                distributor.funded(rootId, address(usd)),
                "and for the second asset too"
            );
            assertLe(distributor.claimed(rootId, address(pot)), 999 ether, "never more than was funded");
            _checkCover();
        }
    }
}
