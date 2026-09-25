// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HousePOTVault} from "./HousePOTVault.sol";
import {HouseRegistry} from "./HouseRegistry.sol";
import {SalePOTReserve} from "./SalePOTReserve.sol";
import {ISeatPowerHook} from "./interfaces/ISeatPowerHook.sol";

/// @title SeatController: the seat ledger of the Playpot platform.
/// @notice A Seat locks `POT_PER_SEAT` of principal for at least `MIN_LOCK`, earns seat-time while it is active,
/// and returns its principal `EXIT_COOLDOWN` after its House asks to leave. Seats are whole numbers; a House may
/// leave with part of a position and keep the rest.
/// @dev The cap is kept in three counters that never overlap — seats set aside for a running sale, seats a
/// settled sale owes, and seats that have become positions — and their sum can never pass `SEAT_CAP`. The
/// contract owns its two custody contracts and is their only caller; nothing here, and no role, can move
/// principal anywhere but back to the House that locked it (P3-HOUSE-SEAT-CONTRACT section 5).
contract SeatController is AccessControl, Pausable, ReentrancyGuard {
    bytes32 public constant SALE_ROLE = keccak256("SALE_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    enum State {
        Pending,
        Active,
        Exiting,
        Withdrawn,
        Closed
    }

    struct Position {
        uint256 houseId;
        /// @dev Seats this position was created with; it never changes.
        uint256 seats;
        uint256 unwithdrawnSeats;
        uint256 principal;
        uint256 exitingSeats;
        uint64 activateAt;
        uint64 activatedAt;
        uint64 minLockEnd;
        uint64 exitReadyAt;
        State state;
    }

    error ZeroAddress();
    error InvalidConfig();
    error InvalidSeatCount();
    error InvalidActivation();
    error SeatCapExceeded(uint256 requested, uint256 cap);
    error NotReserved(uint256 requested, uint256 reserved);
    error NotCommitted(uint256 requested, uint256 committed);
    error UnknownPosition(uint256 positionId);
    error WrongState(uint8 state);
    error NotYetActive(uint256 activateAt);
    error NotHouseOwner(uint256 houseId, address caller);
    error LockNotOver(uint256 minLockEnd);
    error ExitPending(uint256 exitReadyAt);
    error CooldownNotOver(uint256 exitReadyAt);
    error TooManySeats(uint256 requested, uint256 held);
    error NothingToWithdraw(uint256 positionId);
    error NotSpare(uint256 requested, uint256 spare);

    event SeatsReserved(uint256 seats, uint256 reservedOpen);
    event ReservationReleased(uint256 seats, uint256 reservedOpen);
    event SeatsCommitted(uint256 seats, uint256 committedUnclaimed, uint256 potAmount);
    event PositionCreated(
        uint256 indexed positionId, uint256 indexed houseId, uint256 seats, uint256 principal, uint64 activateAt
    );
    event PositionActivated(uint256 indexed positionId, uint64 activatedAt, uint64 minLockEnd);
    event ExitRequested(uint256 indexed positionId, uint256 seats, uint64 exitReadyAt);
    event PrincipalWithdrawn(uint256 indexed positionId, address indexed to, uint256 seats, uint256 amount);
    event SeatPowerHookSet(address indexed hook);
    event UnsoldSalePOTReleased(address indexed to, uint256 amount);

    HouseRegistry public immutable REGISTRY;
    IERC20 public immutable TOKEN;
    HousePOTVault public immutable VAULT;
    SalePOTReserve public immutable RESERVE;
    /// @notice `K`: the principal one Seat locks.
    uint256 public immutable POT_PER_SEAT;
    /// @notice `N_cap`: seats that may ever exist.
    uint256 public immutable SEAT_CAP;
    /// @notice `L`: the minimum lock, counted from activation.
    uint256 public immutable MIN_LOCK;
    /// @notice `T_exit`: the cooldown between asking to leave and withdrawing.
    uint256 public immutable EXIT_COOLDOWN;

    /// @notice Seats set aside for a sale that is still running.
    uint256 public reservedOpen;
    /// @notice Seats a settled sale owes to a buyer who has not claimed them.
    uint256 public committedUnclaimed;
    /// @notice Seats that have become positions, including those already closed. "Ever" is literal.
    uint256 public everIssued;
    uint256 public positionCount;

    ISeatPowerHook public seatPowerHook;

    mapping(uint256 positionId => Position) internal _positions;

    constructor(
        address timelock,
        address guardian,
        HouseRegistry registry,
        IERC20 token,
        uint256 potPerSeat,
        uint256 seatCap,
        uint256 minLock,
        uint256 exitCooldown
    ) {
        if (
            timelock == address(0) || guardian == address(0) || address(registry) == address(0)
                || address(token) == address(0)
        ) {
            revert ZeroAddress();
        }
        if (potPerSeat == 0 || seatCap == 0) revert InvalidConfig();
        REGISTRY = registry;
        TOKEN = token;
        POT_PER_SEAT = potPerSeat;
        SEAT_CAP = seatCap;
        MIN_LOCK = minLock;
        EXIT_COOLDOWN = exitCooldown;
        VAULT = new HousePOTVault(token, address(this));
        RESERVE = new SalePOTReserve(token, address(this));
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    // ============ the cap ============

    function seatsAccountedFor() public view returns (uint256) {
        return everIssued + committedUnclaimed + reservedOpen;
    }

    /// @notice Sets seats aside for a sale that is opening. They count against the cap from this moment.
    function reserveSeats(uint256 seats) external onlyRole(SALE_ROLE) whenNotPaused {
        if (seats == 0) revert InvalidSeatCount();
        uint256 total = seatsAccountedFor() + seats;
        if (total > SEAT_CAP) revert SeatCapExceeded(total, SEAT_CAP);
        reservedOpen += seats;
        emit SeatsReserved(seats, reservedOpen);
    }

    /// @notice Gives back seats a sale did not sell. Only this counter falls.
    function releaseReservation(uint256 seats) external onlyRole(SALE_ROLE) {
        if (seats == 0) revert InvalidSeatCount();
        if (seats > reservedOpen) revert NotReserved(seats, reservedOpen);
        reservedOpen -= seats;
        emit ReservationReleased(seats, reservedOpen);
    }

    /// @notice A settlement: the seats move from the open reservation to what the sale owes, and the reserve
    /// records the matching principal. The `$POT` must already be in the reserve.
    function commitSeats(uint256 seats) external onlyRole(SALE_ROLE) whenNotPaused {
        if (seats == 0) revert InvalidSeatCount();
        if (seats > reservedOpen) revert NotReserved(seats, reservedOpen);
        reservedOpen -= seats;
        committedUnclaimed += seats;
        uint256 amount = seats * POT_PER_SEAT;
        RESERVE.commit(amount);
        emit SeatsCommitted(seats, committedUnclaimed, amount);
    }

    // ============ positions ============

    /// @notice A buyer claims committed seats: the principal moves from the reserve into the House vault and the
    /// position starts, pending activation at `activateAt`.
    function createPosition(uint256 houseId, uint256 seats, uint64 activateAt)
        external
        nonReentrant
        onlyRole(SALE_ROLE)
        whenNotPaused
        returns (uint256 positionId)
    {
        if (seats == 0) revert InvalidSeatCount();
        if (activateAt == 0) revert InvalidActivation();
        // Reverts for a House that does not exist.
        REGISTRY.houseOf(houseId);
        if (seats > committedUnclaimed) revert NotCommitted(seats, committedUnclaimed);
        committedUnclaimed -= seats;
        everIssued += seats;
        uint256 principal = seats * POT_PER_SEAT;
        positionId = ++positionCount;
        _positions[positionId] = Position({
            houseId: houseId,
            seats: seats,
            unwithdrawnSeats: seats,
            principal: principal,
            exitingSeats: 0,
            activateAt: activateAt,
            activatedAt: 0,
            minLockEnd: 0,
            exitReadyAt: 0,
            state: State.Pending
        });
        RESERVE.payClaim(address(VAULT), principal);
        VAULT.creditPrincipal(principal);
        emit PositionCreated(positionId, houseId, seats, principal, activateAt);
    }

    /// @notice Starts a position's clock once its activation time has passed. Anyone may call it: it only ever
    /// starts the minimum lock, and the House cannot be worse off for someone else sending the transaction.
    function activate(uint256 positionId) external nonReentrant {
        Position storage p = _load(positionId);
        if (p.state != State.Pending) revert WrongState(uint8(p.state));
        if (block.timestamp < p.activateAt) revert NotYetActive(p.activateAt);
        _checkpoint(positionId, 0);
        p.activatedAt = uint64(block.timestamp);
        p.minLockEnd = uint64(block.timestamp + MIN_LOCK);
        p.state = State.Active;
        emit PositionActivated(positionId, p.activatedAt, p.minLockEnd);
    }

    /// @notice The House asks to take `seats` out. Those seats stop earning immediately — the hook is told the
    /// number they were earning with before this call changes it — and the cooldown starts.
    function requestExit(uint256 positionId, uint256 seats) external nonReentrant {
        Position storage p = _load(positionId);
        // `Exiting` is admitted here so a second request is told exactly that, not merely "wrong state".
        if (p.state != State.Active && p.state != State.Withdrawn && p.state != State.Exiting) {
            revert WrongState(uint8(p.state));
        }
        address owner = REGISTRY.houseOf(p.houseId).owner;
        if (msg.sender != owner) revert NotHouseOwner(p.houseId, msg.sender);
        if (seats == 0) revert InvalidSeatCount();
        if (seats > p.unwithdrawnSeats) revert TooManySeats(seats, p.unwithdrawnSeats);
        if (p.exitingSeats != 0) revert ExitPending(p.exitReadyAt);
        if (block.timestamp < p.minLockEnd) revert LockNotOver(p.minLockEnd);
        _checkpoint(positionId, p.unwithdrawnSeats - p.exitingSeats);
        p.exitingSeats = seats;
        p.exitReadyAt = uint64(block.timestamp + EXIT_COOLDOWN);
        p.state = State.Exiting;
        emit ExitRequested(positionId, seats, p.exitReadyAt);
    }

    /// @notice Returns the principal of the seats whose cooldown has passed. Anyone may send it; the `$POT` only
    /// ever reaches the House that locked it.
    function withdraw(uint256 positionId) external nonReentrant {
        Position storage p = _load(positionId);
        uint256 seats = p.exitingSeats;
        if (seats == 0) revert NothingToWithdraw(positionId);
        if (block.timestamp < p.exitReadyAt) revert CooldownNotOver(p.exitReadyAt);
        address owner = REGISTRY.houseOf(p.houseId).owner;
        uint256 amount = seats * POT_PER_SEAT;
        p.exitingSeats = 0;
        p.exitReadyAt = 0;
        p.unwithdrawnSeats -= seats;
        p.principal -= amount;
        p.state = p.unwithdrawnSeats == 0 ? State.Closed : State.Withdrawn;
        VAULT.payPrincipal(owner, amount);
        emit PrincipalWithdrawn(positionId, owner, seats, amount);
    }

    // ============ views ============

    function positionOf(uint256 positionId) external view returns (Position memory) {
        Position memory p = _positions[positionId];
        if (p.houseId == 0) revert UnknownPosition(positionId);
        return p;
    }

    /// @notice Seats that earn seat-time right now: none before activation or after closing, and never the seats
    /// whose exit has been requested.
    function eligibleSeats(uint256 positionId) public view returns (uint256) {
        Position memory p = _positions[positionId];
        if (p.state == State.Pending || p.state == State.Closed) return 0;
        return p.unwithdrawnSeats - p.exitingSeats;
    }

    // ============ administration ============

    /// @notice Names the seat-time accounting to checkpoint before any change. Optional: unset, nothing is called.
    function setSeatPowerHook(ISeatPowerHook hook) external onlyRole(DEFAULT_ADMIN_ROLE) {
        seatPowerHook = hook;
        emit SeatPowerHookSet(address(hook));
    }

    /// @notice Returns `$POT` from the sale reserve that no buyer is owed and no open sale needs — the unsold
    /// remainder of a closed sale.
    /// @dev Two lines of defence, and the outer one is the reason this function exists. The reserve on its own
    /// only knows what a settlement has already committed, and before a settlement that is zero: it would hand
    /// over the whole sale principal while a sale is still taking subscriptions, and the settlement that follows
    /// would then revert with `NotFunded` for ever — no claim, no refund, the subscribers' ETH stuck in the
    /// escrow. So the ledger, which is the only contract that knows seats are set aside, excludes the open
    /// reservation here. The reserve's own `NotSpare` stays as the inner check on the committed total.
    function releaseUnsoldSalePOT(address to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 needed = RESERVE.unclaimedSalePOT() + reservedOpen * POT_PER_SEAT;
        uint256 balance = TOKEN.balanceOf(address(RESERVE));
        uint256 spare = balance > needed ? balance - needed : 0;
        if (amount > spare) revert NotSpare(amount, spare);
        RESERVE.releaseUnclaimed(to, amount);
        emit UnsoldSalePOTReleased(to, amount);
    }

    /// @notice The guardian stops new reservations, settlements and positions. It can never stop an exit.
    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ============ internals ============

    function _load(uint256 positionId) internal view returns (Position storage) {
        Position storage p = _positions[positionId];
        if (p.houseId == 0) revert UnknownPosition(positionId);
        return p;
    }

    /// @dev Told before the change, never after; `nonReentrant` on every caller keeps the hook out of the ledger.
    function _checkpoint(uint256 positionId, uint256 eligibleBefore) internal {
        ISeatPowerHook hook = seatPowerHook;
        if (address(hook) != address(0)) hook.checkpoint(positionId, eligibleBefore);
    }
}
