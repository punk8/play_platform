// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {FounderCharter} from "../../src/platform/FounderCharter.sol";
import {HouseRegistry} from "../../src/platform/HouseRegistry.sol";

/// @dev A contract that implements no ERC-721 receiver hook, to prove a Charter reaches it anyway.
contract NoReceiver {}

/// @dev Exposes the internal movement hook so the last line of defence is tested directly: the public entry
/// points already revert, so nothing else can reach `_update` with a transfer or a burn.
contract CharterHarness is FounderCharter {
    constructor() FounderCharter("harness", "H") {}

    function move(address to, uint256 tokenId) external {
        _update(to, tokenId, address(0));
    }
}

/// @dev K2-1 (P3-HOUSE-SEAT-CONTRACT sections 3 and 4): one House per address, a Charter that cannot move,
/// a rights manifest that only binds Houses issued after it, and a guardian that can stop new Houses only.
contract HouseCharterTest is Test {
    FounderCharter internal charter;
    HouseRegistry internal registry;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal sale = address(0x5A1E);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);

    bytes32 internal constant MANIFEST_1 = keccak256("rights-manifest-v1");
    bytes32 internal constant MANIFEST_2 = keccak256("rights-manifest-v2");
    // Cached in setUp: a getter call between vm.prank and its target consumes the prank (forge 1.8).
    bytes32 internal registrarRole;
    bytes32 internal adminRole;

    event CharterIssued(uint256 indexed houseId, address indexed owner, bytes32 rightsManifestHash, bool founding);
    event HouseRegistered(
        uint256 indexed houseId, address indexed owner, uint32 indexed manifestVersion, bool founding
    );
    event RightsManifestSet(uint32 indexed version, bytes32 hash);

    function setUp() public {
        charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        registry = new HouseRegistry(timelock, guardian, charter, MANIFEST_1);
        charter.setRegistry(address(registry));
        registrarRole = registry.REGISTRAR_ROLE();
        adminRole = registry.DEFAULT_ADMIN_ROLE();
        vm.prank(timelock);
        registry.grantRole(registrarRole, sale);
    }

    /// @dev forge 1.8 runs a test's `new` through deployCode: a constructor revert under expectRevert ends the
    /// test early yet still passes, so every reverting construction goes through an external helper.
    function deployRegistry(address timelock_, address guardian_, FounderCharter charter_, bytes32 manifest)
        external
        returns (HouseRegistry)
    {
        return new HouseRegistry(timelock_, guardian_, charter_, manifest);
    }

    function _register(address owner, bool founding) internal returns (uint256) {
        vm.prank(sale);
        return registry.register(owner, founding);
    }

    function test_HC01_ConstructorGuards() public {
        FounderCharter fresh = new FounderCharter("c", "C");
        vm.expectRevert(HouseRegistry.ZeroAddress.selector);
        this.deployRegistry(address(0), guardian, fresh, MANIFEST_1);
        vm.expectRevert(HouseRegistry.ZeroAddress.selector);
        this.deployRegistry(timelock, address(0), fresh, MANIFEST_1);
        vm.expectRevert(HouseRegistry.ZeroAddress.selector);
        this.deployRegistry(timelock, guardian, FounderCharter(address(0)), MANIFEST_1);
        vm.expectRevert(HouseRegistry.InvalidManifest.selector);
        this.deployRegistry(timelock, guardian, fresh, bytes32(0));
        // A registry that did construct is proof the guards are the only reason the others failed.
        HouseRegistry ok = this.deployRegistry(timelock, guardian, fresh, MANIFEST_1);
        assertEq(ok.manifestVersion(), 1);
        assertEq(ok.rightsManifestHash(), MANIFEST_1);
        assertTrue(ok.hasRole(adminRole, timelock));
        assertTrue(ok.hasRole(registrarRole, timelock), "the Timelock may register in a rehearsal");
        assertTrue(ok.hasRole(ok.GUARDIAN_ROLE(), guardian));
        assertFalse(ok.hasRole(adminRole, guardian));
        // The charter names its registry once and never again.
        FounderCharter second = new FounderCharter("c", "C");
        assertEq(second.DEPLOYER(), address(this));
        // Only the deployer names it: a watcher cannot slip in between the deployment and the wiring.
        vm.prank(alice);
        vm.expectRevert(FounderCharter.NotDeployer.selector);
        second.setRegistry(alice);
        vm.expectRevert(FounderCharter.ZeroAddress.selector);
        second.setRegistry(address(0));
        second.setRegistry(address(registry));
        vm.expectRevert(FounderCharter.RegistryAlreadySet.selector);
        second.setRegistry(address(this));
    }

    function test_HC02_RegisterIssuesOneHousePerAddress() public {
        // The registry logs first, then the charter: no external call between this contract's state and its event.
        vm.expectEmit(true, true, true, true, address(registry));
        emit HouseRegistered(1, alice, 1, true);
        vm.expectEmit(true, true, false, true, address(charter));
        emit CharterIssued(1, alice, MANIFEST_1, true);
        uint256 houseId = _register(alice, true);
        assertEq(houseId, 1);
        assertEq(registry.houseIdOf(alice), 1);
        assertEq(charter.ownerOf(1), alice);
        assertEq(charter.balanceOf(alice), 1);
        HouseRegistry.House memory house = registry.houseOf(1);
        assertEq(house.owner, alice);
        assertEq(house.rightsManifestHash, MANIFEST_1);
        assertEq(house.manifestVersion, 1);
        assertTrue(house.founding);
        assertEq(house.createdAt, block.timestamp);
        assertEq(registry.houseCount(), 1);
        // Ids start at 1, so an address with no House reads zero.
        assertEq(registry.houseIdOf(bob), 0);
        // A second registration of the same address is refused, whatever the flag.
        vm.prank(sale);
        vm.expectRevert(abi.encodeWithSelector(HouseRegistry.HouseExists.selector, alice, uint256(1)));
        registry.register(alice, false);
        assertEq(_register(bob, false), 2);
        assertEq(registry.houseCount(), 2);
    }

    function test_HC03_RegisterPermissionsAndInputs() public {
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, registrarRole)
        );
        vm.prank(alice);
        registry.register(alice, true);
        vm.prank(sale);
        vm.expectRevert(HouseRegistry.ZeroAddress.selector);
        registry.register(address(0), true);
        // The charter refuses a mint from anyone but the registry.
        vm.expectRevert(FounderCharter.NotRegistry.selector);
        charter.issue(alice, 99, MANIFEST_1, false);
    }

    function test_HC04_CharterCannotMove() public {
        uint256 houseId = _register(alice, true);
        vm.startPrank(alice);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.transferFrom(alice, bob, houseId);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.safeTransferFrom(alice, bob, houseId);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.safeTransferFrom(alice, bob, houseId, "");
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.approve(bob, houseId);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.setApprovalForAll(bob, true);
        vm.stopPrank();
        assertEq(charter.ownerOf(houseId), alice);
        assertEq(charter.getApproved(houseId), address(0));
        assertFalse(charter.isApprovedForAll(alice, bob));
        // There is no burn: the token cannot be destroyed by anyone.
        assertEq(charter.balanceOf(alice), 1);
    }

    function test_HC04b_TheMovementHookItselfRefusesTransfersAndBurns() public {
        CharterHarness harness = new CharterHarness();
        harness.setRegistry(address(this));
        harness.issue(alice, 1, MANIFEST_1, true);
        // An existing token cannot be moved, and no token can be burned, whatever calls the hook.
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        harness.move(bob, 1);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        harness.move(address(0), 1);
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        harness.move(address(0), 2);
        assertEq(harness.ownerOf(1), alice);
    }

    function test_HC04c_AnOwnerWithoutAReceiverHookStillGetsItsCharter() public {
        // A Charter cannot move, so it cannot be stranded; a plain contract (a multisig without the ERC-721
        // fallback handler) must be able to own one, and registration must not call out to it.
        address plain = address(new NoReceiver());
        uint256 houseId = _register(plain, true);
        assertEq(charter.ownerOf(houseId), plain);
        assertEq(registry.houseIdOf(plain), houseId);
    }

    function test_HC05_ManifestBindsOnlyFutureHouses() public {
        uint256 first = _register(alice, true);
        vm.expectEmit(true, false, false, true, address(registry));
        emit RightsManifestSet(2, MANIFEST_2);
        vm.prank(timelock);
        registry.setRightsManifest(MANIFEST_2);
        assertEq(registry.manifestVersion(), 2);
        assertEq(registry.rightsManifestHash(), MANIFEST_2);
        uint256 second = _register(bob, false);
        assertEq(registry.houseOf(first).rightsManifestHash, MANIFEST_1, "the first House keeps its manifest");
        assertEq(registry.houseOf(first).manifestVersion, 1);
        assertEq(registry.houseOf(second).rightsManifestHash, MANIFEST_2);
        assertEq(registry.houseOf(second).manifestVersion, 2);
        assertEq(charter.rightsManifestHashOf(first), MANIFEST_1);
        assertEq(charter.rightsManifestHashOf(second), MANIFEST_2);
        // Only the admin sets it, it must be non-zero, and setting the same hash twice is refused.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, adminRole)
        );
        vm.prank(guardian);
        registry.setRightsManifest(MANIFEST_1);
        vm.startPrank(timelock);
        vm.expectRevert(HouseRegistry.InvalidManifest.selector);
        registry.setRightsManifest(bytes32(0));
        vm.expectRevert(HouseRegistry.InvalidManifest.selector);
        registry.setRightsManifest(MANIFEST_2);
        vm.stopPrank();
    }

    function test_HC06_GuardianPausesNewHousesOnly() public {
        uint256 houseId = _register(alice, true);
        vm.prank(guardian);
        registry.pause();
        vm.prank(sale);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.register(bob, false);
        // The existing House is untouched by the pause.
        assertEq(registry.houseOf(houseId).owner, alice);
        assertEq(charter.ownerOf(houseId), alice);
        // The guardian cannot unpause; the admin can.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, adminRole)
        );
        vm.prank(guardian);
        registry.unpause();
        vm.prank(timelock);
        registry.unpause();
        assertEq(_register(bob, false), 2);
    }

    function test_HC07_UnknownHouseAndTokenReads() public {
        vm.expectRevert(abi.encodeWithSelector(HouseRegistry.UnknownHouse.selector, uint256(7)));
        registry.houseOf(7);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, uint256(7)));
        charter.ownerOf(7);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, uint256(7)));
        charter.rightsManifestHashOf(7);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, uint256(7)));
        charter.foundingOf(7);
        assertTrue(charter.supportsInterface(0x80ac58cd), "ERC721");
        assertTrue(charter.supportsInterface(0x5b5e139f), "ERC721Metadata");
        // The two reads a caller that must not revert uses: a founding flag, and a House that may not exist.
        uint256 houseId = _register(alice, true);
        assertTrue(charter.foundingOf(houseId), "a founding House says so on its Charter");
        assertEq(registry.houseOfOwner(alice).owner, alice, "the House of an owner that has one");
        assertEq(registry.houseOfOwner(bob).owner, address(0), "and a zeroed struct for one that has none");
        assertEq(registry.houseOfOwner(bob).manifestVersion, 0, "with nothing else filled in either");
    }

    /// @dev The Charter has two independent guards — the four `pure` overrides and the `_update` check — and a
    /// mutation showed that removing either one alone changes nothing an outside caller can see. This is the
    /// test that separates them: it reaches `_update` through the one caller that can, the registry itself, and
    /// asserts that an id already issued cannot be re-pointed at another owner.
    function test_HC09_AnIssuedCharterCannotBeReIssuedToAnotherOwner() public {
        uint256 houseId = _register(alice, true);
        vm.prank(address(registry));
        vm.expectRevert(FounderCharter.TransferDisabled.selector);
        charter.issue(bob, houseId, keccak256("someone else's"), false);
        assertEq(charter.ownerOf(houseId), alice, "the Charter did not move");
        assertEq(charter.balanceOf(bob), 0, "and nobody else gained one");
    }

    function testFuzz_HC08_EveryHouseIsUniqueAndKeepsItsTerms(uint8 count, uint8 switchAt) public {
        uint256 total = uint256(count) % 24 + 1;
        uint256 flip = uint256(switchAt) % total;
        bytes32[] memory expected = new bytes32[](total + 1);
        for (uint256 i = 1; i <= total; i++) {
            if (i == flip + 1) {
                vm.prank(timelock);
                registry.setRightsManifest(keccak256(abi.encode("manifest", i)));
            }
            address owner = address(uint160(0x1000 + i));
            uint256 houseId = _register(owner, i % 2 == 0);
            assertEq(houseId, i, "ids are consecutive from 1");
            assertEq(registry.houseIdOf(owner), i);
            expected[i] = registry.rightsManifestHash();
            assertEq(registry.houseOf(i).rightsManifestHash, expected[i]);
        }
        // Every earlier House still carries the manifest it was issued with.
        for (uint256 i = 1; i <= total; i++) {
            assertEq(registry.houseOf(i).rightsManifestHash, expected[i]);
            assertEq(charter.ownerOf(i), address(uint160(0x1000 + i)));
        }
        assertEq(registry.houseCount(), total);
    }
}
