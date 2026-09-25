// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {IBuybackVenue} from "./interfaces/IBuybackVenue.sol";
import {IPurchasedPotLedger} from "./interfaces/IPurchasedPotLedger.sol";
import {CapitalAllocationPolicy} from "./CapitalAllocationPolicy.sol";

/// @title BuybackExecutor: buys `$POT` with operating money, in batches, under limits.
/// @notice V0.4 page 25. Four destinations with four sets of books, because the source is explicit that a
/// burn, a restock, a liquidity allocation and a partner delivery are different things and must not be
/// summed into one "burned" figure.
/// @dev Three absences carry the guarantees, and each is asserted rather than promised:
/// 1. **No mint.** This contract is not the token's issuance controller and has no selector that could ask
///    to become one.
/// 2. **No price floor.** No function takes a target price and no state holds one. The reference price is
///    used only to bound slippage; it never authorises a trade. The source forbids supporting a fixed price.
/// 3. **No draw on the five dedicated vaults.** Two of the four destinations *are* vaults on that list, and
///    that is not a contradiction: paying **into** the reward reserve and the partner reserve is what
///    restocking and delivery mean. Drawing **from** one is what the source forbids, and there is no
///    function here that could.
contract BuybackExecutor is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant SCALE = 1e18;

    /// @notice Where bought `$POT` goes. Each has its own event, its own running total and its own
    /// disclosure name; nothing in this contract adds them together.
    enum Destination {
        Burn,
        RewardRestock,
        Liquidity,
        PartnerDelivery
    }

    /// @notice D-K6's execution numbers. None has a default.
    struct Limits {
        uint256 maxBatch;
        uint256 minDepth;
        uint16 maxSlippageBps;
        uint16 maxParticipationBps;
        uint64 maxPriceAge;
    }

    error ZeroAddress();
    error InvalidConfig();
    error Paused();
    error NothingToBuy();
    error BatchTooLarge(uint256 spend, uint256 cap);
    error PriceStale(uint64 updatedAt, uint64 maxAge);
    error DepthTooThin(uint256 depth, uint256 minDepth);
    error ParticipationExceeded(uint256 wouldBe, uint256 cap);
    error SlippageExceeded(uint256 realized, uint256 referencePrice, uint16 capBps);
    error VenueMisreported(uint256 said, uint256 actual);
    error NoPotDelivered();
    error NotAuthorized(address caller);
    error VenueNotApproved(address venue);

    event LimitsSet(Limits limits);
    event VenueSet(address indexed venue, bool approved);
    event PausedSet(bool paused, address indexed by);
    event Bought(
        uint64 indexed periodId,
        Destination indexed destination,
        address indexed venue,
        uint256 spent,
        uint256 potOut,
        uint256 referencePrice,
        bool protocolOwnedPool
    );
    /// @dev Four events, four names, on purpose.
    event PermanentlyBurned(uint64 indexed periodId, uint256 amount, uint256 maxSupplyEffectiveAfter);
    event RestockedRewards(uint64 indexed periodId, uint256 amount);
    event AllocatedToLiquidity(uint64 indexed periodId, uint256 amount);
    event DeliveredToPartners(uint64 indexed periodId, uint256 amount);
    /// @notice A fee the protocol's own pool handed back. Money the protocol already had, so the unified
    /// ledger **subtracts** it from revenue. Nothing here ever adds it to anything.
    event InternalFeeRebateRecorded(uint64 indexed periodId, address indexed venue, uint256 amount);

    IERC20 public immutable CASH;
    ERC20Burnable public immutable POT;
    CapitalAllocationPolicy public immutable POLICY;
    /// @notice The budget ledger: `$POT` bought for partners counts against the month's reward commitment cap there.
    IPurchasedPotLedger public immutable LEDGER;
    /// @notice Destinations. Held as addresses to pay **into**; this contract holds no role on any of them.
    address public immutable REWARD_RESERVE;
    address public immutable LIQUIDITY_VAULT;
    address public immutable PARTNER_RESERVE;

    Limits public limits;
    bool public paused;

    uint256 public burnedTotal;
    uint256 public restockedTotal;
    uint256 public liquidityTotal;
    uint256 public partnerDeliveredTotal;
    /// @notice To be removed from protocol revenue, never added to it.
    uint256 public internalFeeRebateTotal;

    mapping(uint64 periodId => mapping(address venue => uint256)) public spentOnVenue;

    /// @notice The venues a batch may be bought on, named by the Timelock. A venue reports the price, the depth and
    /// the volume every limit here is checked against, and it receives the cash, so the key that runs the batches
    /// must not be the one that picks the market: a venue of its own choosing would set its own limits.
    mapping(address venue => bool) public approvedVenue;

    constructor(
        address admin,
        IERC20 cash,
        ERC20Burnable pot,
        CapitalAllocationPolicy policy,
        IPurchasedPotLedger ledger,
        address rewardReserve,
        address liquidityVault,
        address partnerReserve
    ) {
        if (
            admin == address(0) || address(cash) == address(0) || address(pot) == address(0)
                || address(policy) == address(0) || address(ledger) == address(0) || rewardReserve == address(0)
                || liquidityVault == address(0) || partnerReserve == address(0)
        ) revert ZeroAddress();
        CASH = cash;
        POT = pot;
        POLICY = policy;
        LEDGER = ledger;
        REWARD_RESERVE = rewardReserve;
        LIQUIDITY_VAULT = liquidityVault;
        PARTNER_RESERVE = partnerReserve;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function setLimits(Limits calldata next) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (next.maxBatch == 0 || next.maxPriceAge == 0) revert InvalidConfig();
        if (next.maxSlippageBps > BPS || next.maxParticipationBps == 0 || next.maxParticipationBps > BPS) {
            revert InvalidConfig();
        }
        limits = next;
        emit LimitsSet(next);
    }

    /// @notice Names a venue batches may be bought on, or withdraws it. A withdrawn venue refuses the next batch;
    /// nothing already bought is affected.
    function setVenue(IBuybackVenue venue, bool approved) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(venue) == address(0)) revert ZeroAddress();
        approvedVenue[address(venue)] = approved;
        emit VenueSet(address(venue), approved);
    }

    /// @notice Stops buying. **The budget is untouched.** The source pauses on an abnormal price, thin
    /// liquidity, a stale oracle or an insufficient reserve, and preserves the unexecuted budget when it
    /// does. What happens to an unspent budget was fixed by the policy before the period began, so a pause
    /// settles nothing and costs nothing.
    function setPaused(bool value) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        paused = value;
        emit PausedSet(value, msg.sender);
    }

    /// @notice Buys `$POT` on `venue`, spending at most `maxSpend`, and sends it where `destination` says.
    /// @dev A partner purchase draws the partner purse, never the buyback one, and is never counted as a
    /// burn — the source says so in as many words.
    /// @dev Its own struct so each stage below gets its own frame. A single `execute` holding the
    /// observation, the fill and the balances at once is one local past what the stack will carry.
    struct Fill {
        uint256 potOut;
        uint256 spent;
        uint256 rebate;
    }

    /// @notice Buys `$POT` on `venue`, spending at most `maxSpend`, and sends it where `destination` says.
    /// @dev A partner purchase draws the partner purse, never the buyback one, and is never counted as a
    /// burn — the source says so in as many words.
    function execute(uint64 periodId, Destination destination, IBuybackVenue venue, uint256 maxSpend, uint256 minPotOut)
        external
        onlyRole(EXECUTOR_ROLE)
        nonReentrant
    {
        if (paused) revert Paused();
        IBuybackVenue.Observation memory o = _preflight(periodId, venue, maxSpend);
        // Reserves the budget before the money moves; the policy refuses if it is not there.
        POLICY.draw(periodId, destination == Destination.PartnerDelivery, maxSpend);

        Fill memory fill = _fill(venue, maxSpend, minPotOut);
        _checkSlippage(fill.spent, fill.potOut, o.referencePrice);
        // POT bought for partners is a reward commitment like any other (V0.4 p20): counted in this same transaction,
        // so a month with no room refuses the purchase instead of confirming it and taking it back.
        if (destination == Destination.PartnerDelivery) LEDGER.commitPurchasedPot(fill.potOut);
        spentOnVenue[periodId][address(venue)] += fill.spent;
        _recordRebate(periodId, address(venue), fill.rebate, o.protocolOwned);

        emit Bought(periodId, destination, address(venue), fill.spent, fill.potOut, o.referencePrice, o.protocolOwned);
        _route(periodId, destination, fill.potOut);
    }

    function _preflight(uint64 periodId, IBuybackVenue venue, uint256 maxSpend)
        internal
        view
        returns (IBuybackVenue.Observation memory o)
    {
        // Before the venue is asked anything: an unapproved venue's answers are worth nothing.
        if (!approvedVenue[address(venue)]) revert VenueNotApproved(address(venue));
        if (maxSpend == 0) revert NothingToBuy();
        if (maxSpend > limits.maxBatch) revert BatchTooLarge(maxSpend, limits.maxBatch);
        o = venue.observe(periodId);
        if (block.timestamp > uint256(o.updatedAt) + limits.maxPriceAge) {
            revert PriceStale(o.updatedAt, limits.maxPriceAge);
        }
        if (o.depth < limits.minDepth) revert DepthTooThin(o.depth, limits.minDepth);
        uint256 participationCap = (o.periodVolume * limits.maxParticipationBps) / BPS;
        uint256 wouldBe = spentOnVenue[periodId][address(venue)] + maxSpend;
        if (wouldBe > participationCap) revert ParticipationExceeded(wouldBe, participationCap);
    }

    /// @dev What the venue says it did is checked against the balances that actually moved, both ways.
    function _fill(IBuybackVenue venue, uint256 maxSpend, uint256 minPotOut) internal returns (Fill memory fill) {
        uint256 potBefore = POT.balanceOf(address(this));
        uint256 cashBefore = CASH.balanceOf(address(this));
        CASH.forceApprove(address(venue), maxSpend);
        (fill.potOut, fill.spent, fill.rebate) = venue.buy(maxSpend, minPotOut);
        CASH.forceApprove(address(venue), 0);

        uint256 actualPot = POT.balanceOf(address(this)) - potBefore;
        uint256 actualCash = cashBefore - CASH.balanceOf(address(this));
        if (fill.potOut != actualPot) revert VenueMisreported(fill.potOut, actualPot);
        if (fill.spent != actualCash) revert VenueMisreported(fill.spent, actualCash);
        if (fill.potOut == 0) revert NoPotDelivered();
    }

    function _recordRebate(uint64 periodId, address venue, uint256 rebate, bool protocolOwned) internal {
        if (rebate == 0) return;
        // Only a pool the protocol owns can hand its own fee back. Anything else claiming to is refused.
        if (!protocolOwned) revert VenueMisreported(rebate, 0);
        internalFeeRebateTotal += rebate;
        emit InternalFeeRebateRecorded(periodId, venue, rebate);
    }

    /// @dev The **realized** price, not the quoted one. A venue that quotes well and fills badly is caught.
    function _checkSlippage(uint256 spent, uint256 potOut, uint256 referencePrice) internal view {
        if (referencePrice == 0) revert SlippageExceeded(0, 0, limits.maxSlippageBps);
        uint256 realized = (spent * SCALE) / potOut;
        if (realized <= referencePrice) return; // paying less than the reference is not slippage
        if (((realized - referencePrice) * BPS) / referencePrice > limits.maxSlippageBps) {
            revert SlippageExceeded(realized, referencePrice, limits.maxSlippageBps);
        }
    }

    function _route(uint64 periodId, Destination destination, uint256 amount) internal {
        if (destination == Destination.Burn) {
            POT.burn(amount);
            burnedTotal += amount;
            // Read back rather than computed: the token is what decides, and page 24's rule that a burn does
            // not reopen issuance space lives there.
            emit PermanentlyBurned(periodId, amount, _maxSupplyEffective());
        } else if (destination == Destination.RewardRestock) {
            IERC20(address(POT)).safeTransfer(REWARD_RESERVE, amount);
            restockedTotal += amount;
            emit RestockedRewards(periodId, amount);
        } else if (destination == Destination.Liquidity) {
            IERC20(address(POT)).safeTransfer(LIQUIDITY_VAULT, amount);
            liquidityTotal += amount;
            emit AllocatedToLiquidity(periodId, amount);
        } else {
            IERC20(address(POT)).safeTransfer(PARTNER_RESERVE, amount);
            partnerDeliveredTotal += amount;
            emit DeliveredToPartners(periodId, amount);
        }
    }

    function _maxSupplyEffective() internal view returns (uint256 value) {
        (bool ok, bytes memory data) = address(POT).staticcall(abi.encodeWithSignature("maxSupplyEffective()"));
        if (ok && data.length >= 32) value = abi.decode(data, (uint256));
    }
}
