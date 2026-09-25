// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {RewardRootManager} from "./RewardRootManager.sol";

/// @title RewardDistributor: custody of confirmed reward roots and bitmap claims.
/// @notice Funded only by its manager, per root, and never beyond its own balance. A claim presents a V0.4 p28
/// leaf (chain, distributor, root, allocation, beneficiary, house, asset, amount, tranche); the leaf hash is
/// double-hashed, so a proof from another root, chain or distributor, or for another amount, cannot verify.
/// Every (root, tranche) has its own allocation bitmap. A beneficiary claims directly, or signs an EIP-712
/// authorization that binds the recipient, a nonce and a deadline so that whoever submits it cannot redirect
/// or replay it. Contract wallets sign through ERC-1271.
contract RewardDistributor is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct ClaimAuthorization {
        uint256 rootId;
        uint256 allocationId;
        address beneficiary;
        uint256 houseId;
        uint256 rawAmount;
        uint256 trancheId;
        address recipient;
        uint256 nonce;
        uint256 deadline;
    }

    /// @dev The V0.4 p28 leaf fields that vary per claim (chain, distributor and asset are fixed here).
    struct Leaf {
        uint256 rootId;
        uint256 allocationId;
        address beneficiary;
        uint256 houseId;
        uint256 rawAmount;
        uint256 trancheId;
    }

    bytes32 public constant CLAIM_TYPEHASH = keccak256(
        "ClaimAuthorization(uint256 rootId,uint256 allocationId,address beneficiary,uint256 houseId,uint256 rawAmount,uint256 trancheId,address recipient,uint256 nonce,uint256 deadline)"
    );

    error NotManager();
    error ZeroAddress();
    error InsufficientFunding(uint256 liability, uint256 held);
    error RootNotClaimable(uint256 rootId);
    error TrancheLocked(uint256 unlockAt);
    error InvalidTranche();
    error InvalidProof();
    error AlreadyClaimed(uint256 rootId, uint256 trancheId, uint256 allocationId);
    error RootFundsExceeded(uint256 rootId);
    error ExpiredAuthorization(uint256 deadline);
    error InvalidNonce(uint256 expected);
    error InvalidSignature();

    event RootFunded(uint256 indexed rootId, uint256 amount);
    event RewardClaimed(
        uint256 indexed rootId,
        uint256 indexed allocationId,
        address indexed beneficiary,
        address recipient,
        uint256 trancheId,
        uint256 amount
    );

    RewardRootManager public immutable MANAGER;
    IERC20 public immutable ASSET;

    mapping(uint256 rootId => uint256) public funded;
    mapping(uint256 rootId => uint256) public claimed;
    /// @dev Sum over roots of funded minus claimed; the balance must always cover it.
    uint256 public liability;
    mapping(uint256 rootId => mapping(uint256 trancheId => mapping(uint256 word => uint256))) internal _claimedBits;
    mapping(address beneficiary => uint256) public nonces;

    constructor(RewardRootManager manager, IERC20 asset) EIP712("Playpot RewardDistributor", "1") {
        if (address(manager) == address(0) || address(asset) == address(0)) revert ZeroAddress();
        MANAGER = manager;
        ASSET = asset;
    }

    /// @notice Records funds the manager just released for `rootId`; reverts unless the balance covers everything owed.
    function fund(uint256 rootId, uint256 amount) external {
        if (msg.sender != address(MANAGER)) revert NotManager();
        funded[rootId] += amount;
        liability += amount;
        uint256 held = ASSET.balanceOf(address(this));
        if (held < liability) revert InsufficientFunding(liability, held);
        emit RootFunded(rootId, amount);
    }

    /// @notice The beneficiary claims its own leaf; the payment goes to the caller.
    function claim(
        uint256 rootId,
        uint256 allocationId,
        uint256 houseId,
        uint256 rawAmount,
        uint256 trancheId,
        bytes32[] calldata proof
    ) external nonReentrant {
        _claim(
            Leaf({
                rootId: rootId,
                allocationId: allocationId,
                beneficiary: msg.sender,
                houseId: houseId,
                rawAmount: rawAmount,
                trancheId: trancheId
            }),
            msg.sender,
            proof
        );
    }

    /// @notice Anyone submits a leaf on behalf of its beneficiary, who signed where the payment goes.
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
                rawAmount: auth.rawAmount,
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

    /// @notice The V0.4 p28 leaf, bound to this chain, this distributor and the reward asset.
    function leafHash(
        uint256 rootId,
        uint256 allocationId,
        address beneficiary,
        uint256 houseId,
        uint256 rawAmount,
        uint256 trancheId
    ) public view returns (bytes32) {
        return keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(
                        block.chainid,
                        address(this),
                        rootId,
                        allocationId,
                        beneficiary,
                        houseId,
                        address(ASSET),
                        rawAmount,
                        trancheId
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
                    auth.rawAmount,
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
        RewardRootManager.Root memory root = MANAGER.rootOf(leaf.rootId);
        if (root.status != RewardRootManager.RootStatus.Confirmed) revert RootNotClaimable(leaf.rootId);
        uint256 unlockAt = MANAGER.trancheUnlockTime(leaf.rootId, leaf.trancheId);
        if (block.timestamp < unlockAt) revert TrancheLocked(unlockAt);
        bytes32 hash =
            leafHash(leaf.rootId, leaf.allocationId, leaf.beneficiary, leaf.houseId, leaf.rawAmount, leaf.trancheId);
        if (!MerkleProof.verifyCalldata(proof, root.merkleRoot, hash)) revert InvalidProof();
        (uint256 word, uint256 mask) = _bit(leaf.allocationId);
        if (_claimedBits[leaf.rootId][leaf.trancheId][word] & mask != 0) {
            revert AlreadyClaimed(leaf.rootId, leaf.trancheId, leaf.allocationId);
        }
        _claimedBits[leaf.rootId][leaf.trancheId][word] |= mask;
        uint256 newClaimed = claimed[leaf.rootId] + leaf.rawAmount;
        if (newClaimed > funded[leaf.rootId]) revert RootFundsExceeded(leaf.rootId);
        claimed[leaf.rootId] = newClaimed;
        liability -= leaf.rawAmount;
        ASSET.safeTransfer(recipient, leaf.rawAmount);
        emit RewardClaimed(leaf.rootId, leaf.allocationId, leaf.beneficiary, recipient, leaf.trancheId, leaf.rawAmount);
    }

    function _bit(uint256 allocationId) internal pure returns (uint256 word, uint256 mask) {
        word = allocationId >> 8;
        mask = 1 << (allocationId & 0xff);
    }
}
