// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PartnerDistributionManager} from "./PartnerDistributionManager.sol";

/// @title PartnerDistributor: custody of a funded distribution, and the claims against it.
/// @notice Holds every confirmed root's assets and pays each beneficiary its own leaf, once per tranche. Several
/// assets can be paid by one root, so the asset is part of the leaf and the books are kept per (root, asset).
/// @dev **Nothing expires.** There is no deadline after which an unclaimed allocation returns to the protocol,
/// and no function that could take one back — not for an operator, not for the Timelock. If a beneficiary cannot
/// take delivery of an asset today, the obligation simply stays owed until they can
/// (P3-PARTNER-DISTRIBUTION-CONTRACT section 4).
contract PartnerDistributor is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct ClaimAuthorization {
        uint256 rootId;
        uint256 allocationId;
        address beneficiary;
        uint256 houseId;
        address asset;
        uint256 amount;
        uint256 trancheId;
        address recipient;
        uint256 nonce;
        uint256 deadline;
    }

    /// @dev The V0.4 p28 leaf fields that vary per claim; the chain and this address are fixed.
    struct Leaf {
        uint256 rootId;
        uint256 allocationId;
        address beneficiary;
        uint256 houseId;
        address asset;
        uint256 amount;
        uint256 trancheId;
    }

    bytes32 public constant CLAIM_TYPEHASH = keccak256(
        "ClaimAuthorization(uint256 rootId,uint256 allocationId,address beneficiary,uint256 houseId,address asset,uint256 amount,uint256 trancheId,address recipient,uint256 nonce,uint256 deadline)"
    );

    error NotManager();
    error ZeroAddress();
    error InsufficientFunding(uint256 liability, uint256 held);
    error RootNotClaimable(uint256 rootId);
    error TrancheLocked(uint256 unlockAt);
    error InvalidProof();
    error AlreadyClaimed(uint256 rootId, uint256 trancheId, uint256 allocationId);
    error RootFundsExceeded(uint256 rootId);
    error NothingToRefund(uint256 rootId);
    error ExpiredAuthorization(uint256 deadline);
    error InvalidNonce(uint256 expected);
    error InvalidSignature();

    event RootFunded(uint256 indexed rootId, address indexed asset, uint256 amount);
    event RootRefunded(uint256 indexed rootId, address indexed asset, uint256 amount, address to);
    event DistributionClaimed(
        uint256 indexed rootId,
        uint256 indexed allocationId,
        address indexed beneficiary,
        address recipient,
        address asset,
        uint256 trancheId,
        uint256 amount
    );

    PartnerDistributionManager public immutable MANAGER;

    mapping(uint256 rootId => mapping(address asset => uint256)) public funded;
    mapping(uint256 rootId => mapping(address asset => uint256)) public claimed;
    /// @dev Per asset, the sum over roots of funded minus claimed; the balance must always cover it.
    mapping(address asset => uint256) public liability;
    mapping(uint256 rootId => mapping(uint256 trancheId => mapping(uint256 word => uint256))) internal _claimedBits;
    mapping(address beneficiary => uint256) public nonces;

    constructor(PartnerDistributionManager manager) EIP712("Playpot PartnerDistributor", "1") {
        if (address(manager) == address(0)) revert ZeroAddress();
        MANAGER = manager;
    }

    // ============ the manager's two calls ============

    /// @notice Records assets the manager just moved here for a root; reverts unless the balance covers everything owed.
    function fund(uint256 rootId, IERC20 asset, uint256 amount) external {
        if (msg.sender != address(MANAGER)) revert NotManager();
        funded[rootId][address(asset)] += amount;
        uint256 owed = liability[address(asset)] + amount;
        liability[address(asset)] = owed;
        uint256 held = asset.balanceOf(address(this));
        if (held < owed) revert InsufficientFunding(owed, held);
        emit RootFunded(rootId, address(asset), amount);
    }

    /// @notice Gives a voided root's assets back. Only the manager decides that, and only before a confirmation.
    function refund(uint256 rootId, IERC20 asset, address to) external {
        if (msg.sender != address(MANAGER)) revert NotManager();
        uint256 amount = funded[rootId][address(asset)] - claimed[rootId][address(asset)];
        if (amount == 0) return;
        funded[rootId][address(asset)] -= amount;
        liability[address(asset)] -= amount;
        asset.safeTransfer(to, amount);
        emit RootRefunded(rootId, address(asset), amount, to);
    }

    // ============ claims ============

    /// @notice The beneficiary claims its own leaf; the payment goes to the caller.
    function claim(
        uint256 rootId,
        uint256 allocationId,
        uint256 houseId,
        address asset,
        uint256 amount,
        uint256 trancheId,
        bytes32[] calldata proof
    ) external nonReentrant {
        _claim(
            Leaf({
                rootId: rootId,
                allocationId: allocationId,
                beneficiary: msg.sender,
                houseId: houseId,
                asset: asset,
                amount: amount,
                trancheId: trancheId
            }),
            msg.sender,
            proof
        );
    }

    /// @notice A claim somebody else sends, authorised by the beneficiary's signature. The recipient, the nonce
    /// and the deadline are all inside what was signed, so a relayer can choose none of them.
    function claimFor(ClaimAuthorization calldata auth, bytes calldata signature, bytes32[] calldata proof)
        external
        nonReentrant
    {
        if (auth.recipient == address(0)) revert ZeroAddress();
        if (block.timestamp > auth.deadline) revert ExpiredAuthorization(auth.deadline);
        uint256 expectedNonce = nonces[auth.beneficiary];
        if (auth.nonce != expectedNonce) revert InvalidNonce(expectedNonce);
        if (!SignatureChecker.isValidSignatureNow(auth.beneficiary, hashAuthorization(auth), signature)) {
            revert InvalidSignature();
        }
        nonces[auth.beneficiary] = expectedNonce + 1;
        _claim(
            Leaf({
                rootId: auth.rootId,
                allocationId: auth.allocationId,
                beneficiary: auth.beneficiary,
                houseId: auth.houseId,
                asset: auth.asset,
                amount: auth.amount,
                trancheId: auth.trancheId
            }),
            auth.recipient,
            proof
        );
    }

    // ============ views ============

    function isClaimed(uint256 rootId, uint256 trancheId, uint256 allocationId) external view returns (bool) {
        (uint256 word, uint256 mask) = _bit(allocationId);
        return _claimedBits[rootId][trancheId][word] & mask != 0;
    }

    /// @notice What a root still owes in an asset.
    function outstanding(uint256 rootId, address asset) external view returns (uint256) {
        return funded[rootId][asset] - claimed[rootId][asset];
    }

    /// @notice The V0.4 p28 leaf, bound to this chain, this distributor and the asset it pays.
    function leafHash(
        uint256 rootId,
        uint256 allocationId,
        address beneficiary,
        uint256 houseId,
        address asset,
        uint256 amount,
        uint256 trancheId
    ) public view returns (bytes32) {
        return leafHashFor(
            block.chainid, address(this), rootId, allocationId, beneficiary, houseId, asset, amount, trancheId
        );
    }

    /// @notice The same leaf for any chain and any distributor. Only `leafHash` is used to verify a claim; this
    /// exists so the engine that builds a root, and anybody checking its work, can recompute a leaf for a
    /// deployment other than this one — including before it exists.
    function leafHashFor(
        uint256 chainId,
        address distributor,
        uint256 rootId,
        uint256 allocationId,
        address beneficiary,
        uint256 houseId,
        address asset,
        uint256 amount,
        uint256 trancheId
    ) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(
                        chainId, distributor, rootId, allocationId, beneficiary, houseId, asset, amount, trancheId
                    )
                )
            )
        );
    }

    function hashAuthorization(ClaimAuthorization calldata auth) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    CLAIM_TYPEHASH,
                    auth.rootId,
                    auth.allocationId,
                    auth.beneficiary,
                    auth.houseId,
                    auth.asset,
                    auth.amount,
                    auth.trancheId,
                    auth.recipient,
                    auth.nonce,
                    auth.deadline
                )
            )
        );
    }

    // ============ internals ============

    function _claim(Leaf memory leaf, address recipient, bytes32[] calldata proof) internal {
        _check(leaf, proof);
        _pay(leaf, recipient);
    }

    /// @dev Its own frame: the root struct, the proof and the bitmap word together need most of a stack.
    function _check(Leaf memory leaf, bytes32[] calldata proof) internal {
        PartnerDistributionManager.Root memory root = MANAGER.rootOf(leaf.rootId);
        if (root.status != PartnerDistributionManager.Status.Confirmed) revert RootNotClaimable(leaf.rootId);
        uint256 unlockAt = MANAGER.trancheUnlockTime(leaf.rootId, leaf.trancheId);
        if (block.timestamp < unlockAt) revert TrancheLocked(unlockAt);
        if (!MerkleProof.verifyCalldata(proof, root.merkleRoot, _hashOf(leaf))) revert InvalidProof();
        (uint256 word, uint256 mask) = _bit(leaf.allocationId);
        if (_claimedBits[leaf.rootId][leaf.trancheId][word] & mask != 0) {
            revert AlreadyClaimed(leaf.rootId, leaf.trancheId, leaf.allocationId);
        }
        _claimedBits[leaf.rootId][leaf.trancheId][word] |= mask;
    }

    /// @dev The books, then the transfer, then the event — in that order and in their own frame.
    function _pay(Leaf memory leaf, address recipient) internal {
        uint256 newClaimed = claimed[leaf.rootId][leaf.asset] + leaf.amount;
        if (newClaimed > funded[leaf.rootId][leaf.asset]) revert RootFundsExceeded(leaf.rootId);
        claimed[leaf.rootId][leaf.asset] = newClaimed;
        liability[leaf.asset] -= leaf.amount;
        IERC20(leaf.asset).safeTransfer(recipient, leaf.amount);
        emit DistributionClaimed(
            leaf.rootId, leaf.allocationId, leaf.beneficiary, recipient, leaf.asset, leaf.trancheId, leaf.amount
        );
    }

    function _hashOf(Leaf memory leaf) internal view returns (bytes32) {
        return leafHash(
            leaf.rootId, leaf.allocationId, leaf.beneficiary, leaf.houseId, leaf.asset, leaf.amount, leaf.trancheId
        );
    }

    function _bit(uint256 allocationId) internal pure returns (uint256 word, uint256 mask) {
        word = allocationId >> 8;
        mask = 1 << (allocationId & 0xff);
    }
}
