// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {IEpochManager} from "./interfaces/IEpochManager.sol";
import {IPOTSupply} from "./interfaces/IPOTSupply.sol";
import {ITreasuryVault} from "./interfaces/ITreasuryVault.sol";
import {ICapitalAllocationController} from "./interfaces/ICapitalAllocationController.sol";
import {IPurchasedPotLedger} from "./interfaces/IPurchasedPotLedger.sol";
import {L2Block} from "./lib/L2Block.sol";

/// @title CapitalAllocationController: the single budget ledger of the Playpot platform.
/// @notice Two ledgers with one version counter. (1) Token inventory commitments: four sub-budgets
/// (`App`, `Stake`, `Launch`, `LaunchApp`) whose sum never exceeds the inventory total, plus a monthly cap equal to
/// `MONTHLY_CAP_BPS` of the complete supply snapshotted at the start of each month (an epoch is the
/// month). Reservations are atomic; a release returns both counters, a confirmation keeps them forever
/// (claims never refund the cap). (2) Cash uses: committed cash never exceeds the backed available budget
/// and every commitment pays out through the treasury vault. Every mutation bumps `ledgerVersion`, and
/// every allocator call names the version it was computed against.
/// @dev The monthly cap is the global one of V0.4 p21: dApp rewards, staking, the launch subsidies **and** the `$POT`
/// bought for partner distributions all count toward it. That last kind consumes no inventory bucket (it was bought,
/// not taken from the reward reserve), so it has its own entry, `commitPurchasedPot`, and its own role.
contract CapitalAllocationController is ICapitalAllocationController, IPurchasedPotLedger, AccessControl, ReentrancyGuard {
    using Checkpoints for Checkpoints.Trace256;

    bytes32 public constant BUDGET_ROLE = keccak256("BUDGET_ROLE");
    bytes32 public constant ALLOCATOR_ROLE = keccak256("ALLOCATOR_ROLE");
    /// @notice Held by the buyback executor, for `commitPurchasedPot` and nothing else.
    bytes32 public constant PURCHASE_ROLE = keccak256("PURCHASE_ROLE");
    uint256 public constant BPS = 10_000;

    error ZeroAddress();
    error InvalidConfig();
    error InvalidAmount();
    error InventoryExceeded();
    error BudgetBelowCommitted();
    error BucketBudgetExceeded(Bucket bucket);
    error BeforeEpochGenesis();
    error NotCurrentEpoch();
    error AlreadyCheckpointed();
    error MonthlyCapExceeded(uint64 monthId);
    error VersionMismatch(uint64 expected, uint64 actual);
    error UnknownReservation(uint256 id);
    error NotReleasable(uint256 id);
    error NotConfirmable(uint256 id);
    error CashBudgetExceeded();

    event InventoryTotalSet(uint256 total, uint64 version);
    event BucketBudgetSet(Bucket indexed bucket, uint256 amount, uint64 version);
    event MonthCheckpointed(uint64 indexed monthId, uint256 completeSupply);
    event CapitalCommitted(
        uint256 indexed id,
        Bucket indexed bucket,
        uint256 indexed protocolId,
        uint64 epochId,
        uint64 monthId,
        uint256 amount,
        uint64 version
    );
    event ReservationReleased(uint256 indexed id, uint64 version);
    event ReservationConfirmed(uint256 indexed id, uint64 version);
    event BackedBudgetSet(IERC20 indexed asset, uint256 amount, uint64 version);
    event CashCommitted(
        IERC20 indexed asset, bytes32 indexed useId, address indexed to, uint256 amount, uint64 version
    );
    event PurchasedPotCommitted(uint64 indexed monthId, uint256 amount, uint64 version);

    IPOTSupply public immutable POT;
    IEpochManager public immutable override EPOCHS;
    ITreasuryVault public immutable VAULT;
    uint256 public immutable MONTHLY_CAP_BPS;

    uint256 public inventoryTotal;
    uint256[4] public bucketBudget;
    uint256[4] public bucketCommitted;
    mapping(uint64 monthId => uint256) public monthStartCompleteSupply;
    mapping(uint64 monthId => bool) public monthCheckpointed;
    mapping(uint64 monthId => uint256) public monthlyRewardCommitted;
    /// @notice Every `$POT` bought for partner distributions so far; the part of `monthlyRewardCommitted` no bucket holds.
    uint256 public purchasedPotCommitted;
    mapping(uint256 id => Reservation) internal _reservations;
    uint256 public reservationCount;
    uint64 public override ledgerVersion;
    mapping(IERC20 asset => uint256) public backedAvailableBudget;
    mapping(IERC20 asset => uint256) public committedCash;
    /// @dev `committedCash[asset]` by block number. Cash leaves the treasury only through `commitCash`, so the
    /// difference between today's figure and a past block's is exactly what left since that block — which is what
    /// a NAV snapshot of that block cannot know about (PlatformReservations).
    mapping(IERC20 asset => Checkpoints.Trace256) internal _committedCashHistory;

    constructor(address timelock, IPOTSupply pot, IEpochManager epochs, ITreasuryVault vault, uint256 monthlyCapBps) {
        if (
            timelock == address(0) || address(pot) == address(0) || address(epochs) == address(0)
                || address(vault) == address(0)
        ) revert ZeroAddress();
        if (monthlyCapBps > BPS) revert InvalidConfig();
        POT = pot;
        EPOCHS = epochs;
        VAULT = vault;
        MONTHLY_CAP_BPS = monthlyCapBps;
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(BUDGET_ROLE, timelock);
    }

    modifier atVersion(uint64 expectedVersion) {
        if (expectedVersion != ledgerVersion) revert VersionMismatch(expectedVersion, ledgerVersion);
        _;
    }

    // ============ budgets (Timelock) ============

    function setInventoryTotal(uint256 total) external onlyRole(BUDGET_ROLE) {
        if (_bucketSum() > total) revert InventoryExceeded();
        inventoryTotal = total;
        emit InventoryTotalSet(total, ++ledgerVersion);
    }

    function setBucketBudget(Bucket bucket, uint256 amount) external onlyRole(BUDGET_ROLE) {
        uint256 index = uint256(bucket);
        if (amount < bucketCommitted[index]) revert BudgetBelowCommitted();
        if (_bucketSum() - bucketBudget[index] + amount > inventoryTotal) revert InventoryExceeded();
        bucketBudget[index] = amount;
        emit BucketBudgetSet(bucket, amount, ++ledgerVersion);
    }

    function setBackedAvailableBudget(IERC20 asset, uint256 amount) external onlyRole(BUDGET_ROLE) {
        if (amount < committedCash[asset]) revert BudgetBelowCommitted();
        backedAvailableBudget[asset] = amount;
        emit BackedBudgetSet(asset, amount, ++ledgerVersion);
    }

    // ============ monthly cap ============

    /// @notice Fixes the month's complete supply once, at the current epoch; anyone may call. `reserve`
    /// takes the snapshot lazily when nobody did.
    function checkpointEpoch(uint64 monthId) public {
        if (monthId == 0 || monthId != EPOCHS.currentEpoch()) revert NotCurrentEpoch();
        if (monthCheckpointed[monthId]) revert AlreadyCheckpointed();
        _checkpoint(monthId);
    }

    function monthlyCap(uint64 monthId) public view returns (uint256) {
        return (monthStartCompleteSupply[monthId] * MONTHLY_CAP_BPS) / BPS;
    }

    // ============ token inventory commitments (allocator) ============

    function reserve(Bucket bucket, uint256 protocolId, uint256 amount, uint64 epochId, uint64 expectedVersion)
        external
        onlyRole(ALLOCATOR_ROLE)
        atVersion(expectedVersion)
        returns (uint256 id)
    {
        if (amount == 0) revert InvalidAmount();
        uint256 index = uint256(bucket);
        if (bucketCommitted[index] + amount > bucketBudget[index]) revert BucketBudgetExceeded(bucket);
        uint64 monthId = EPOCHS.currentEpoch();
        if (monthId == 0) revert BeforeEpochGenesis();
        if (!monthCheckpointed[monthId]) _checkpoint(monthId);
        if (monthlyRewardCommitted[monthId] + amount > monthlyCap(monthId)) revert MonthlyCapExceeded(monthId);
        bucketCommitted[index] += amount;
        monthlyRewardCommitted[monthId] += amount;
        id = ++reservationCount;
        _reservations[id] = Reservation({
            bucket: bucket,
            status: ReservationStatus.Reserved,
            epochId: epochId,
            monthId: monthId,
            protocolId: protocolId,
            amount: amount
        });
        emit CapitalCommitted(id, bucket, protocolId, epochId, monthId, amount, ++ledgerVersion);
    }

    /// @notice Cancels a reservation before confirmation; both the bucket and the monthly counter get it back.
    function release(uint256 id, uint64 expectedVersion) external onlyRole(ALLOCATOR_ROLE) atVersion(expectedVersion) {
        Reservation storage r = _reservations[id];
        if (r.status == ReservationStatus.None) revert UnknownReservation(id);
        if (r.status != ReservationStatus.Reserved) revert NotReleasable(id);
        r.status = ReservationStatus.Released;
        bucketCommitted[uint256(r.bucket)] -= r.amount;
        monthlyRewardCommitted[r.monthId] -= r.amount;
        emit ReservationReleased(id, ++ledgerVersion);
    }

    /// @notice Confirms a reservation: from here on it stays counted, whether or not it is ever claimed.
    function confirm(uint256 id, uint64 expectedVersion) external onlyRole(ALLOCATOR_ROLE) atVersion(expectedVersion) {
        Reservation storage r = _reservations[id];
        if (r.status == ReservationStatus.None) revert UnknownReservation(id);
        if (r.status != ReservationStatus.Reserved) revert NotConfirmable(id);
        r.status = ReservationStatus.Confirmed;
        emit ReservationConfirmed(id, ++ledgerVersion);
    }

    /// @notice Counts `$POT` bought for partner distributions against the month's reward commitment cap (V0.4 p20).
    /// The executor calls it in the purchase's own transaction, so a purchase the month has no room for never happens:
    /// nothing is confirmed and later taken back. Final like a confirmation: bought is committed, and a claim never
    /// gives the cap back.
    function commitPurchasedPot(uint256 amount) external onlyRole(PURCHASE_ROLE) {
        if (amount == 0) revert InvalidAmount();
        uint64 monthId = EPOCHS.currentEpoch();
        if (monthId == 0) revert BeforeEpochGenesis();
        if (!monthCheckpointed[monthId]) _checkpoint(monthId);
        if (monthlyRewardCommitted[monthId] + amount > monthlyCap(monthId)) revert MonthlyCapExceeded(monthId);
        monthlyRewardCommitted[monthId] += amount;
        purchasedPotCommitted += amount;
        emit PurchasedPotCommitted(monthId, amount, ++ledgerVersion);
    }

    // ============ cash uses (allocator) ============

    function commitCash(IERC20 asset, bytes32 useId, address to, uint256 amount, uint64 expectedVersion)
        external
        onlyRole(ALLOCATOR_ROLE)
        atVersion(expectedVersion)
        nonReentrant
    {
        if (amount == 0) revert InvalidAmount();
        if (to == address(0)) revert ZeroAddress();
        if (committedCash[asset] + amount > backedAvailableBudget[asset]) revert CashBudgetExceeded();
        committedCash[asset] += amount;
        // Keyed by the chain's own block number: a NAV snapshot's `toBlock` is looked up here, and on an Arbitrum
        // chain `block.number` is the parent chain's (L2Block).
        _committedCashHistory[asset].push(L2Block.number(), committedCash[asset]);
        uint64 version = ++ledgerVersion;
        VAULT.withdraw(asset, to, amount);
        emit CashCommitted(asset, useId, to, amount, version);
    }

    // ============ views ============

    /// @notice `committedCash[asset]` as it stood at the end of `blockNumber`, the chain's own block number (0 before
    /// the first commitment).
    function committedCashAt(IERC20 asset, uint256 blockNumber) external view returns (uint256) {
        return _committedCashHistory[asset].upperLookupRecent(blockNumber);
    }

    function reservationOf(uint256 id) external view returns (Reservation memory) {
        return _reservations[id];
    }

    function bucketSum() external view returns (uint256) {
        return _bucketSum();
    }

    // ============ internals ============

    function _checkpoint(uint64 monthId) internal {
        uint256 supply = POT.completeSupply();
        monthStartCompleteSupply[monthId] = supply;
        monthCheckpointed[monthId] = true;
        emit MonthCheckpointed(monthId, supply);
    }

    function _bucketSum() internal view returns (uint256) {
        return bucketBudget[0] + bucketBudget[1] + bucketBudget[2] + bucketBudget[3];
    }
}
