// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EpochManager} from "./EpochManager.sol";
import {HouseRegistry} from "./HouseRegistry.sol";
import {SaleEscrow} from "./SaleEscrow.sol";
import {SeatController} from "./SeatController.sol";

/// @title GenesisSale: the founding sale of Playpot Seats.
/// @notice Someone eligible subscribes with ETH for whole Seats. After the window one `settle()` decides: with
/// enough sold, the `$POT` of every sold Seat is committed in the reserve and the ETH is assigned by the frozen
/// use split in the same transaction; otherwise every subscriber takes their own ETH back. A claim then registers
/// the subscriber's House if it has none and opens the Seat position.
/// @dev The terms are frozen once and can never change, by anybody. Until an eligibility root is set nothing can
/// be subscribed — there is no "open to everyone" switch to leave on by accident. No role can move subscribers'
/// ETH anywhere but the frozen uses on success or its own subscriber on failure
/// (P3-GENESIS-SALE-CONTRACT).
contract GenesisSale is AccessControl, ReentrancyGuard {
    uint256 public constant BPS = 10_000;
    uint256 public constant USE_COUNT = 4;

    enum State {
        Draft,
        Frozen,
        Open,
        Settled,
        Failed
    }

    struct Use {
        address to;
        uint16 bps;
    }

    struct Terms {
        uint256 priceWeiPerSeat;
        uint256 seatsForSale;
        uint256 softCapSeats;
        uint64 saleStart;
        uint64 saleEnd;
        /// @dev The last moment the sale can be settled. A sale still undecided after it fails, whatever it sold, and
        /// every subscriber takes their ETH back (V0.4 p12: a sale not settled by its deadline refunds its subscribers).
        uint64 settleBy;
        /// @dev When every genesis position activates; a claim after it activates in the next epoch instead.
        uint64 activationTime;
        /// @dev Merkle root over `keccak256(abi.encode(subscriber, maxSeats))`. Zero means nobody may subscribe.
        bytes32 eligibilityRoot;
        /// @dev The hash of the published terms these figures come from.
        bytes32 termsHash;
        Use[USE_COUNT] uses;
    }

    struct Allocation {
        address subscriber;
        uint256 seats;
        uint256 paid;
        bool claimed;
        bool refunded;
    }

    error ZeroAddress();
    error InvalidTerms();
    error WrongState(uint8 state);
    error NotOpen(uint64 saleStart, uint64 saleEnd);
    error SaleNotOver(uint64 saleEnd);
    error InvalidSeatCount();
    error WrongPayment(uint256 expected, uint256 sent);
    error EligibilityRequired();
    error NotEligible();
    error OverSubjectCap(uint256 requested, uint256 cap);
    error SoldOut(uint256 requested, uint256 left);
    error UnknownAllocation(uint256 allocationId);
    error NotSubscriber(uint256 allocationId, address caller);
    error AlreadyClaimed(uint256 allocationId);
    error AlreadyRefunded(uint256 allocationId);
    error UnknownUse(uint256 index);
    error NothingOwed(uint256 index);
    error TransferFailed();

    event TermsFrozen(
        bytes32 indexed termsHash, uint256 seatsForSale, uint256 priceWeiPerSeat, bytes32 eligibilityRoot
    );
    event Subscribed(uint256 indexed allocationId, address indexed subscriber, uint256 seats, uint256 paid);
    event Settled(uint256 seatsSold, uint256 accepted);
    event Failed(uint256 seatsSold, uint256 softCapSeats);
    event UseAssigned(uint256 indexed index, address indexed to, uint256 amount);
    event UseWithdrawn(uint256 indexed index, address indexed to, uint256 amount);
    event Claimed(
        uint256 indexed allocationId, address indexed subscriber, uint256 indexed positionId, uint256 houseId
    );
    event Refunded(uint256 indexed allocationId, address indexed subscriber, uint256 amount);

    HouseRegistry public immutable REGISTRY;
    SeatController public immutable SEATS;
    EpochManager public immutable EPOCHS;
    SaleEscrow public immutable ESCROW;

    State public state;
    uint256 public seatsSold;
    uint256 public allocationCount;

    Terms internal _terms;
    /// @notice What a settlement assigned to each use and nobody has taken yet.
    uint256[USE_COUNT] internal _useOwed;
    mapping(uint256 allocationId => Allocation) internal _allocations;
    /// @notice Seats a subject has taken across all of its subscriptions; its cap in the list counts the total.
    mapping(address subscriber => uint256) public seatsOf;

    constructor(address timelock, HouseRegistry registry, SeatController seats, EpochManager epochs) {
        if (
            timelock == address(0) || address(registry) == address(0) || address(seats) == address(0)
                || address(epochs) == address(0)
        ) revert ZeroAddress();
        REGISTRY = registry;
        SEATS = seats;
        EPOCHS = epochs;
        ESCROW = new SaleEscrow(address(this));
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
    }

    // ============ terms ============

    /// @notice Fixes the terms for good and sets the seats aside on the ledger. Once only, whoever asks after.
    function freezeTerms(Terms calldata terms) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (state != State.Draft) revert WrongState(uint8(state));
        if (terms.priceWeiPerSeat == 0 || terms.seatsForSale == 0) revert InvalidTerms();
        if (terms.softCapSeats == 0 || terms.softCapSeats > terms.seatsForSale) revert InvalidTerms();
        if (terms.saleStart < block.timestamp || terms.saleEnd <= terms.saleStart) revert InvalidTerms();
        if (terms.settleBy <= terms.saleEnd) revert InvalidTerms();
        if (terms.activationTime < terms.saleEnd) revert InvalidTerms();
        if (terms.termsHash == bytes32(0)) revert InvalidTerms();
        uint256 total;
        for (uint256 i = 0; i < USE_COUNT; i++) {
            if (terms.uses[i].to == address(0)) revert InvalidTerms();
            total += terms.uses[i].bps;
        }
        if (total != BPS) revert InvalidTerms();
        _terms = terms;
        state = State.Frozen;
        SEATS.reserveSeats(terms.seatsForSale);
        emit TermsFrozen(terms.termsHash, terms.seatsForSale, terms.priceWeiPerSeat, terms.eligibilityRoot);
    }

    function terms() external view returns (Terms memory) {
        return _terms;
    }

    // ============ subscription ============

    /// @notice Subscribes for `seats` whole Seats at the frozen price. `maxSeats` is this subject's cap in the
    /// eligibility list, and the proof must cover exactly that pair.
    function subscribe(uint256 seats, uint256 maxSeats, bytes32[] calldata proof)
        external
        payable
        nonReentrant
        returns (uint256 allocationId)
    {
        if (state != State.Frozen && state != State.Open) revert WrongState(uint8(state));
        Terms memory t = _terms;
        if (block.timestamp < t.saleStart || block.timestamp >= t.saleEnd) revert NotOpen(t.saleStart, t.saleEnd);
        if (seats == 0) revert InvalidSeatCount();
        uint256 due = seats * t.priceWeiPerSeat;
        if (msg.value != due) revert WrongPayment(due, msg.value);
        if (t.eligibilityRoot == bytes32(0)) revert EligibilityRequired();
        if (!_verify(proof, t.eligibilityRoot, keccak256(abi.encode(msg.sender, maxSeats)))) revert NotEligible();
        uint256 taken = seatsOf[msg.sender] + seats;
        if (taken > maxSeats) revert OverSubjectCap(taken, maxSeats);
        uint256 left = t.seatsForSale - seatsSold;
        if (seats > left) revert SoldOut(seats, left);
        if (state == State.Frozen) state = State.Open;
        seatsSold += seats;
        seatsOf[msg.sender] = taken;
        allocationId = ++allocationCount;
        _allocations[allocationId] =
            Allocation({subscriber: msg.sender, seats: seats, paid: due, claimed: false, refunded: false});
        ESCROW.deposit{value: msg.value}(msg.sender);
        emit Subscribed(allocationId, msg.sender, seats, due);
    }

    // ============ settlement ============

    /// @notice Decides the sale once the window has closed. Anyone may call it; the outcome is the same. After
    /// `settleBy` the only outcome is failure: a sale that could not be settled in time — the principal line not yet
    /// in the reserve, say — must not keep its subscribers' ETH in escrow with no way back.
    /// @dev The settlement **assigns** the ETH to the four frozen uses; it does not send it. A use that cannot
    /// receive ETH — the market liquidity vault holds ERC-20 pool assets and has no `receive`, so the obvious
    /// choice for the LP line is exactly such an address — would otherwise make this call revert for ever, and a
    /// sale stuck in `Open` can be neither claimed nor refunded. With the money assigned here and taken by
    /// `withdrawUse`, one unreachable recipient costs that one line its withdrawal and nothing else.
    function settle() external nonReentrant {
        if (state != State.Frozen && state != State.Open) revert WrongState(uint8(state));
        Terms memory t = _terms;
        if (block.timestamp < t.saleEnd) revert SaleNotOver(t.saleEnd);
        if (seatsSold < t.softCapSeats || block.timestamp > t.settleBy) {
            state = State.Failed;
            // Every seat set aside goes back to the ledger; nothing was committed, so nothing is owed in POT.
            SEATS.releaseReservation(t.seatsForSale);
            emit Failed(seatsSold, t.softCapSeats);
            return;
        }
        state = State.Settled;
        // The POT of every sold seat is committed before any ETH moves.
        SEATS.commitSeats(seatsSold);
        uint256 unsold = t.seatsForSale - seatsSold;
        if (unsold > 0) SEATS.releaseReservation(unsold);
        uint256 amount = ESCROW.accept();
        uint256 assigned;
        for (uint256 i = 0; i < USE_COUNT; i++) {
            // The rounding remainder goes to the last use, so the four shares are exactly the accepted total.
            uint256 share = i == USE_COUNT - 1 ? amount - assigned : (amount * t.uses[i].bps) / BPS;
            assigned += share;
            _useOwed[i] = share;
            emit UseAssigned(i, t.uses[i].to, share);
        }
        emit Settled(seatsSold, amount);
    }

    /// @notice Pays a use the share the settlement assigned to it. Anyone may send it: the recipient and the
    /// amount are both fixed by the frozen terms, so there is nothing for a caller to choose.
    function withdrawUse(uint256 index) external nonReentrant returns (uint256 amount) {
        if (state != State.Settled) revert WrongState(uint8(state));
        if (index >= USE_COUNT) revert UnknownUse(index);
        amount = _useOwed[index];
        if (amount == 0) revert NothingOwed(index);
        _useOwed[index] = 0;
        address to = _terms.uses[index].to;
        ESCROW.payUse(to, amount);
        emit UseWithdrawn(index, to, amount);
    }

    /// @notice What the settlement assigned to a use and nobody has taken yet.
    function useOwedOf(uint256 index) external view returns (uint256) {
        if (index >= USE_COUNT) revert UnknownUse(index);
        return _useOwed[index];
    }

    // ============ claim and refund ============

    /// @notice Turns an allocation into a Seat position: the House is registered if the subscriber has none, and
    /// the position opens at the frozen activation time, or at the next epoch if that moment has passed.
    function claim(uint256 allocationId) external nonReentrant returns (uint256 positionId) {
        if (state != State.Settled) revert WrongState(uint8(state));
        Allocation storage a = _load(allocationId);
        if (msg.sender != a.subscriber) revert NotSubscriber(allocationId, msg.sender);
        if (a.claimed) revert AlreadyClaimed(allocationId);
        a.claimed = true;
        uint256 houseId = REGISTRY.houseIdOf(msg.sender);
        if (houseId == 0) houseId = REGISTRY.register(msg.sender, true);
        positionId = SEATS.createPosition(houseId, a.seats, _activationFor());
        emit Claimed(allocationId, msg.sender, positionId, houseId);
    }

    /// @notice Takes a subscriber's own ETH back after a failed sale. Nobody else can move it, ever.
    function refund(uint256 allocationId) external nonReentrant {
        if (state != State.Failed) revert WrongState(uint8(state));
        Allocation storage a = _load(allocationId);
        if (msg.sender != a.subscriber) revert NotSubscriber(allocationId, msg.sender);
        if (a.refunded) revert AlreadyRefunded(allocationId);
        a.refunded = true;
        uint256 amount = a.paid;
        // A failed delivery reverts the whole call, including this flag, so the money stays owed.
        try ESCROW.payRefund(msg.sender, amount) {
            emit Refunded(allocationId, msg.sender, amount);
        } catch {
            revert TransferFailed();
        }
    }

    function allocationOf(uint256 allocationId) external view returns (Allocation memory) {
        Allocation memory a = _allocations[allocationId];
        if (a.subscriber == address(0)) revert UnknownAllocation(allocationId);
        return a;
    }

    // ============ internals ============

    function _load(uint256 allocationId) internal view returns (Allocation storage) {
        Allocation storage a = _allocations[allocationId];
        if (a.subscriber == address(0)) revert UnknownAllocation(allocationId);
        return a;
    }

    /// @dev Genesis positions share one activation moment; a claim after it starts at the next epoch, so a late
    /// claimer never counts seat-time it did not hold.
    function _activationFor() internal view returns (uint64) {
        uint64 at = _terms.activationTime;
        if (block.timestamp < at) return at;
        return uint64(EPOCHS.epochStart(EPOCHS.epochAt(block.timestamp) + 1));
    }

    /// @dev An ordered-pair Merkle proof: the same shape the eligibility service produces off chain.
    function _verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) internal pure returns (bool) {
        bytes32 node = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            node = node < proof[i] ? keccak256(abi.encode(node, proof[i])) : keccak256(abi.encode(proof[i], node));
        }
        return node == root;
    }
}
