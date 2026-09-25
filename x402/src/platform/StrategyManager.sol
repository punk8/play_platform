// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IStrategyAdapter} from "./interfaces/IStrategyAdapter.sol";
import {IReservations} from "./interfaces/IReservations.sol";
import {NAVRegistry} from "./NAVRegistry.sol";

/// @title StrategyManager: the restricted external strategy of V0.4 page 23.
/// @notice The treasury funds this contract by an explicit transfer; it funds approved adapters, one position
/// at a time, under quota, concentration, cash-floor and zero-leverage limits measured against **net assets
/// minus what operating distributions have reserved**.
/// @dev Two asymmetries carry most of the safety, and both are the source's own:
/// 1. Every check below bars *opening* a position. **None of them bars leaving one.** The source stops new
///    risk when a position cannot be left, its price is invalid, or the instrument is suspended; a rule that
///    also stopped leaving would trap the treasury in exactly the conditions it should be leaving.
/// 2. There is no path from here to the five dedicated vaults. This contract holds no role on any of them and
///    names none of them (plan section 2.3 item 7).
contract StrategyManager is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant STRATEGIST_ROLE = keccak256("STRATEGIST_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant SCALE = 1e18;

    /// @notice Every one of these is an input. V0.4 calls the first an inherited bound still to be verified,
    /// so none of them has a default here.
    struct Limits {
        /// @notice Total deployed <= base × totalBps / 10000 (the source's 20%-30%).
        uint16 totalBps;
        /// @notice One underlying <= base × perUnderlyingBps / 10000 (the source's 5%-10%).
        uint16 perUnderlyingBps;
        /// @notice Cash >= base × cashFloorBps / 10000 (the source's 30%, kept "as a reference").
        uint16 cashFloorBps;
        uint16 maxPriceDeviationBps;
        uint16 maxExitSlippageBps;
        uint64 minRebalanceInterval;
        /// @notice The absolute cash floor for operating and user obligations, which the ratio sits beside
        /// rather than replaces.
        uint256 cashFloorAbsolute;
        uint256 maxTicket;
        /// @notice How old a confirmed NAV snapshot may be and still authorise new risk.
        uint256 navMaxAge;
    }

    struct AdapterInfo {
        bool known;
        bool approved;
        bytes32 underlying;
        /// @notice What this manager has put in, at cost. Not a valuation.
        uint256 costBasis;
        uint64 lastActionAt;
    }

    error ZeroAddress();
    error InvalidConfig();
    error NotKnown(address adapter);
    error NotApproved(address adapter);
    /// @dev For the entry points two roles may call. `AccessControl`'s own error names one role, and naming
    /// only one of two would say something false about why the call was refused.
    error NotAuthorized(address caller);
    error AlreadyKnown(address adapter);
    error WrongAsset(address adapter);
    error WrongUnderlying(address adapter);
    error EnteringPaused();
    error AssetOrVenueInvalid(address adapter);
    error PriceInvalid(address adapter);
    error Halted(address adapter);
    error PriceDeviation(uint256 oracle, uint256 pool, uint256 capBps);
    error NoExitRoute(address adapter);
    error ExitSlippage(uint256 value, uint256 proceeds, uint256 capBps);
    error TooSoon(uint64 earliest);
    error TicketTooLarge(uint256 amount, uint256 cap);
    error Leveraged(address adapter, uint256 debt);
    error TotalQuotaExceeded(uint256 deployed, uint256 cap);
    error ConcentrationExceeded(bytes32 underlying, uint256 exposure, uint256 cap);
    error CashBelowFloor(uint256 cash, uint256 floor);
    error AdapterMisreported(uint256 said, uint256 actual);
    error NothingHappened();
    error NotRecoverable(uint256 amount, uint256 recoverable);
    error MultiplierAppliedTwice();

    event LimitsSet(Limits limits);
    event AdapterApproved(address indexed adapter, bytes32 indexed underlying);
    event AdapterRevoked(address indexed adapter, address indexed by);
    event EnteringPausedSet(bool paused, address indexed by);
    event Entered(address indexed adapter, bytes32 indexed underlying, uint256 amount, uint256 deployedAfter);
    event Exited(
        address indexed adapter,
        bytes32 indexed underlying,
        uint256 proceeds,
        uint256 costBasisDisposed,
        uint256 executionCosts,
        uint256 feesCollected
    );
    event LossRecognised(uint256 amount, uint256 recognisedTotal);
    event Swept(address indexed to, uint256 amount);

    IERC20 public immutable ASSET;
    NAVRegistry public immutable NAV;
    IReservations public immutable RESERVATIONS;
    /// @notice Where swept cash goes back to. Held only as a destination; this contract has no role on it.
    address public immutable TREASURY;

    Limits public limits;
    bool public enteringPaused;

    uint256 public deployed;
    mapping(address adapter => AdapterInfo) internal _adapters;
    mapping(bytes32 underlying => uint256) public exposureOf;

    // ---- the realized result, term by term, exactly as V0.4 page 23 states it ----
    /// @notice What the positions left fetched **before** the venue's execution costs: the cash that arrived plus
    /// what the venue took out of it on the way. Subtracting `executionCosts` from a figure that is already net of
    /// them would count every cost twice.
    uint256 public settledProceeds;
    uint256 public feesNotAlreadyIncluded;
    uint256 public disposedCostBasis;
    uint256 public executionCosts;
    /// @notice How much realized loss has already been taken at the unified surplus layer. The source's rule
    /// — a historical loss is made good at that layer exactly once — is enforced by never letting this exceed
    /// the loss that actually exists.
    uint256 public lossRecovered;

    constructor(address admin, IERC20 asset, NAVRegistry nav, IReservations reservations, address treasury) {
        if (
            admin == address(0) || address(asset) == address(0) || address(nav) == address(0)
                || address(reservations) == address(0) || treasury == address(0)
        ) revert ZeroAddress();
        ASSET = asset;
        NAV = nav;
        RESERVATIONS = reservations;
        TREASURY = treasury;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ============ configuration ============

    function setLimits(Limits calldata next) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (next.totalBps == 0 || next.totalBps > BPS) revert InvalidConfig();
        if (next.perUnderlyingBps == 0 || next.perUnderlyingBps > next.totalBps) revert InvalidConfig();
        if (next.cashFloorBps > BPS) revert InvalidConfig();
        if (next.maxPriceDeviationBps > BPS || next.maxExitSlippageBps > BPS) revert InvalidConfig();
        if (next.maxTicket == 0 || next.navMaxAge == 0) revert InvalidConfig();
        limits = next;
        emit LimitsSet(next);
    }

    /// @notice Approving an adapter names an asset and a venue. V0.4 requires each specific asset, chain and
    /// venue to be verified item by item before it is enabled.
    function approveAdapter(IStrategyAdapter adapter, bytes32 expectedUnderlying)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (address(adapter) == address(0)) revert ZeroAddress();
        AdapterInfo storage info = _adapters[address(adapter)];
        if (info.known) revert AlreadyKnown(address(adapter));
        if (address(adapter.asset()) != address(ASSET)) revert WrongAsset(address(adapter));
        bytes32 declared = adapter.underlying();
        if (declared != expectedUnderlying || declared == bytes32(0)) revert WrongUnderlying(address(adapter));
        uint256 debt = adapter.debtValue();
        if (debt != 0) revert Leveraged(address(adapter), debt);
        info.known = true;
        info.approved = true;
        info.underlying = declared;
        emit AdapterApproved(address(adapter), declared);
    }

    /// @notice Stops new positions in this adapter. It does **not** stop leaving one: a revoked adapter still
    /// holds money, and the way to get it back is `exit`.
    function revokeAdapter(address adapter) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        AdapterInfo storage info = _adapters[adapter];
        if (!info.known) revert NotKnown(adapter);
        info.approved = false;
        emit AdapterRevoked(adapter, msg.sender);
    }

    function setEnteringPaused(bool paused) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        enteringPaused = paused;
        emit EnteringPausedSet(paused, msg.sender);
    }

    // ============ the base every limit is measured against ============

    /// @notice Qualified net assets that nothing has spoken for yet. A stale or missing NAV **reverts** here,
    /// through `latestValid`, and this contract deliberately does not catch it: no current valuation, no new
    /// risk (P3-STRATEGY-CONTRACT section 3).
    function base() public view returns (uint256) {
        uint256 net = NAV.latestValid(limits.navMaxAge).netAssets;
        uint256 reserved = RESERVATIONS.reservedValue();
        return net > reserved ? net - reserved : 0;
    }

    /// @notice Cash the treasury system still holds in the settlement asset: this contract's and the vault's.
    /// The source's floor is stated against the Treasury, not against one contract's balance.
    function cash() public view returns (uint256) {
        return ASSET.balanceOf(address(this)) + ASSET.balanceOf(TREASURY);
    }

    /// @notice The ratio floor and the absolute floor sit beside each other; the binding one is the larger.
    function cashFloor() public view returns (uint256) {
        uint256 ratio = (base() * limits.cashFloorBps) / BPS;
        return ratio > limits.cashFloorAbsolute ? ratio : limits.cashFloorAbsolute;
    }

    // ============ opening a position ============

    function enter(IStrategyAdapter adapter, uint256 amount, uint256 minPositionValue)
        external
        onlyRole(STRATEGIST_ROLE)
        nonReentrant
    {
        AdapterInfo storage info = _adapters[address(adapter)];
        if (!info.known) revert NotKnown(address(adapter));
        if (!info.approved) revert NotApproved(address(adapter));
        if (enteringPaused) revert EnteringPaused();
        if (amount == 0) revert NothingHappened();
        if (amount > limits.maxTicket) revert TicketTooLarge(amount, limits.maxTicket);
        uint64 earliest = info.lastActionAt + limits.minRebalanceInterval;
        if (block.timestamp < earliest) revert TooSoon(earliest);
        _gate(adapter);

        uint256 before = ASSET.balanceOf(address(this));
        ASSET.safeTransfer(address(adapter), amount);
        uint256 spent = adapter.enter(amount, minPositionValue);
        // The adapter's own number is checked against the balance it actually moved. An adapter that says one
        // thing and takes another is the whole reason the manager holds the money.
        uint256 actual = before - ASSET.balanceOf(address(this));
        if (spent != actual) revert AdapterMisreported(spent, actual);
        if (spent == 0) revert NothingHappened();

        info.costBasis += spent;
        info.lastActionAt = uint64(block.timestamp);
        deployed += spent;
        exposureOf[info.underlying] += spent;

        _checkLimits(adapter, info.underlying);
        emit Entered(address(adapter), info.underlying, spent, deployed);
    }

    /// @dev Everything that bars **new** risk. Deliberately not called by `exit`.
    function _gate(IStrategyAdapter adapter) internal view {
        IStrategyAdapter.Health memory h = adapter.health();
        if (!h.assetValid || !h.venueValid) revert AssetOrVenueInvalid(address(adapter));
        if (!h.priceValid) revert PriceInvalid(address(adapter));
        if (h.halted) revert Halted(address(adapter));

        uint256 oracle = adjustedPrice(h);
        uint256 diff = oracle > h.poolPrice ? oracle - h.poolPrice : h.poolPrice - oracle;
        if (oracle == 0 || (diff * BPS) / oracle > limits.maxPriceDeviationBps) {
            revert PriceDeviation(oracle, h.poolPrice, limits.maxPriceDeviationBps);
        }

        (bool routable, uint256 proceeds) = adapter.exitQuote();
        if (!routable) revert NoExitRoute(address(adapter));
        uint256 value = adapter.positionValue();
        if (value != 0) {
            uint256 shortfall = value > proceeds ? value - proceeds : 0;
            if ((shortfall * BPS) / value > limits.maxExitSlippageBps) {
                revert ExitSlippage(value, proceeds, limits.maxExitSlippageBps);
            }
        }
    }

    function _checkLimits(IStrategyAdapter adapter, bytes32 underlying) internal view {
        uint256 b = base();
        uint256 totalCap = (b * limits.totalBps) / BPS;
        if (deployed > totalCap) revert TotalQuotaExceeded(deployed, totalCap);
        uint256 assetCap = (b * limits.perUnderlyingBps) / BPS;
        uint256 exposure = exposureOf[underlying];
        if (exposure > assetCap) revert ConcentrationExceeded(underlying, exposure, assetCap);
        uint256 floor = cashFloor();
        uint256 held = cash();
        if (held < floor) revert CashBelowFloor(held, floor);
        uint256 debt = adapter.debtValue();
        if (debt != 0) revert Leveraged(address(adapter), debt);
    }

    // ============ leaving one ============

    /// @notice Leaves part or all of a position. **None of `enter`'s gates apply.** Not the pause, not a halt,
    /// not a stale price, not the rebalance interval, and not whether the adapter is still approved.
    function exit(IStrategyAdapter adapter, uint16 shareBps, uint256 minProceeds) external nonReentrant {
        if (!hasRole(STRATEGIST_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        AdapterInfo storage info = _adapters[address(adapter)];
        if (!info.known) revert NotKnown(address(adapter));
        if (shareBps == 0 || shareBps > BPS) revert InvalidConfig();

        uint256 before = ASSET.balanceOf(address(this));
        (uint256 proceeds, uint256 costs, uint256 fees) = adapter.exit(shareBps, minProceeds);
        uint256 actual = ASSET.balanceOf(address(this)) - before;
        if (proceeds != actual) revert AdapterMisreported(proceeds, actual);

        // The manager's own book, never the adapter's word for it. `shareBps == BPS` divides exactly, so a
        // full exit clears the basis to zero; a partial one leaves the rest behind, which is the point.
        uint256 costBasisDisposed = (info.costBasis * shareBps) / BPS;

        info.costBasis -= costBasisDisposed;
        info.lastActionAt = uint64(block.timestamp);
        deployed -= costBasisDisposed;
        exposureOf[info.underlying] -= costBasisDisposed;

        // `proceeds` is what arrived, net of the venue's costs; the book is kept gross so that the identity
        // subtracts each cost exactly once.
        settledProceeds += proceeds + costs;
        feesNotAlreadyIncluded += fees;
        disposedCostBasis += costBasisDisposed;
        executionCosts += costs;

        uint256 debt = adapter.debtValue();
        if (debt != 0) revert Leveraged(address(adapter), debt);
        emit Exited(address(adapter), info.underlying, proceeds, costBasisDisposed, costs, fees);
    }

    // ============ the result ============

    /// @notice `realizedNetResult = settledProceeds + feesNotAlreadyIncluded − disposedCostBasis − executionCosts`.
    /// @dev Signed, because it can be negative, and there is **no impermanent-loss term anywhere**: the
    /// disposed cost basis and the proceeds already carry the whole move, and subtracting an IL figure on top
    /// would book the same loss twice, which the source rules out in as many words.
    function realizedNetResult() public view returns (int256) {
        return int256(settledProceeds + feesNotAlreadyIncluded) - int256(disposedCostBasis + executionCosts);
    }

    /// @notice How much realized loss the unified surplus layer may still recover. Once recovered it never
    /// becomes recoverable again, and a later profit only lowers this — it never reopens what was taken.
    function lossRecoverable() public view returns (uint256) {
        int256 net = realizedNetResult();
        if (net >= 0) return 0;
        uint256 loss = uint256(-net);
        return loss > lossRecovered ? loss - lossRecovered : 0;
    }

    function recogniseLoss(uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 recoverable = lossRecoverable();
        if (amount == 0 || amount > recoverable) revert NotRecoverable(amount, recoverable);
        lossRecovered += amount;
        emit LossRecognised(amount, lossRecovered);
    }

    /// @notice `relativeHODL = currentLPValue − matchedPassiveHoldValue`. A **disclosure**: it is pure, it is
    /// never added to `realizedNetResult`, and no state in this contract depends on it. The passive-hold
    /// figure comes from outside, and this contract will not invent one.
    function relativeHODL(uint256 currentLPValue, uint256 matchedPassiveHoldValue) public pure returns (int256) {
        return int256(currentLPValue) - int256(matchedPassiveHoldValue);
    }

    /// @notice The oracle price with the corporate-action multiplier applied **exactly once**.
    /// @dev A multiplier the oracle already contains must not be multiplied in again. A report that carries
    /// a multiplier and also claims the oracle
    /// already contains it is not resolved silently in either direction — it is refused.
    function adjustedPrice(IStrategyAdapter.Health memory h) public pure returns (uint256) {
        if (h.corporateMultiplier == 0) revert MultiplierAppliedTwice();
        if (h.oracleIncludesMultiplier) {
            if (h.corporateMultiplier != SCALE) revert MultiplierAppliedTwice();
            return h.oraclePrice;
        }
        return (h.oraclePrice * h.corporateMultiplier) / SCALE;
    }

    // ============ cash back to the treasury ============

    function sweep(uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (amount == 0) revert NothingHappened();
        ASSET.safeTransfer(TREASURY, amount);
        emit Swept(TREASURY, amount);
    }

    function adapterOf(address adapter) external view returns (AdapterInfo memory) {
        return _adapters[adapter];
    }
}
