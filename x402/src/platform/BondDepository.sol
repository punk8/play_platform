// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {POTToken} from "./POTToken.sol";
import {IssuanceController} from "./IssuanceController.sol";

/// @title BondDepository: eligible external assets in, a vesting `$POT` commitment out.
/// @notice V0.4 page 29. The asset lands, the commitment is reserved and the position is created **in one
/// transaction**; a failure anywhere rolls the whole thing back.
/// @dev What this contract is not, each an absence rather than a promise:
/// - **It does not sell Seats.** No selector here creates, registers or funds one, and it holds no role on
///   the Seat or registry contracts.
/// - **It does not replace the genesis escrow.** It holds no role there and cannot move anything inside it.
/// - **A bond is not Seat principal until it is minted and vested.** Before a claim a buyer's balance from a
///   bond is zero: the supply is committed, not minted, and a commitment is not a balance.
contract BondDepository is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant PROGRAM_ROLE = keccak256("PROGRAM_ROLE");
    bytes32 public constant QUOTER_ROLE = keccak256("QUOTER_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant SCALE = 1e18;

    struct Program {
        IERC20 asset;
        /// @dev Cached so a purchase does not have to trust a decimals() call made mid-flight.
        uint8 assetDecimals;
        uint16 discountBps;
        /// @notice The source proposes 7–30 days and calls even that unverified, so it is an input.
        uint64 vestingSeconds;
        uint256 capacity;
        uint256 sold;
        uint64 opensAt;
        uint64 closesAt;
        bool exists;
        bool closed;
    }

    /// @notice What a purchase is priced from. Published by a role and **expiring**, because the price
    /// source is undecided (D-K11): a stale quote is refused rather than used.
    struct Quote {
        uint256 referencePrice;
        /// @notice The accounting value of one whole unit of the bond asset, at `SCALE`.
        uint256 assetPrice;
        uint64 observationWindow;
        uint64 expiresAt;
        bytes32 evidenceHash;
    }

    struct Position {
        uint64 programId;
        address owner;
        uint256 assetIn;
        uint256 potCommitted;
        uint256 claimed;
        uint64 start;
        uint64 end;
        uint256 commitmentId;
    }

    error ZeroAddress();
    error InvalidConfig();
    error UnknownProgram(uint64 id);
    error ProgramClosed(uint64 id);
    error ProgramNotOpenYet(uint64 opensAt);
    error ProgramExpired(uint64 closesAt);
    error NoQuote(uint64 id);
    error QuoteExpired(uint64 expiresAt);
    error SellingPaused();
    error NothingToBuy();
    error CapacityExceeded(uint256 wouldBe, uint256 capacity);
    error BelowMinimum(uint256 potOut, uint256 minimum);
    error UnknownPosition(uint256 id);
    error NothingVested(uint256 id);
    error NotAuthorized(address caller);

    event ProgramOpened(
        uint64 indexed id, IERC20 indexed asset, uint16 discountBps, uint64 vestingSeconds, uint256 capacity
    );
    event ProgramClosedEvent(uint64 indexed id, address indexed by);
    event QuoteSet(uint64 indexed programId, uint256 referencePrice, uint256 assetPrice, uint64 expiresAt);
    event SellingPausedSet(bool paused, address indexed by);
    event Purchased(
        uint256 indexed positionId,
        uint64 indexed programId,
        address indexed buyer,
        uint256 assetIn,
        uint256 valueIn,
        uint256 bondPrice,
        uint256 potCommitted,
        uint256 commitmentId
    );
    event Claimed(uint256 indexed positionId, address indexed owner, uint256 amount, uint256 claimedTotal);

    POTToken public immutable POT;
    IssuanceController public immutable ISSUANCE;
    /// @notice Where the eligible assets land, in the same call they are taken. Held only as a destination;
    /// this contract has no role on it and cannot take anything back out.
    address public immutable CUSTODY;

    bool public sellingPaused;
    uint64 public programCount;
    uint256 public positionCount;
    mapping(uint64 id => Program) internal _programs;
    mapping(uint64 programId => Quote) internal _quotes;
    mapping(uint256 id => Position) internal _positions;

    constructor(address admin, POTToken pot, IssuanceController issuance, address custody) {
        if (
            admin == address(0) || address(pot) == address(0) || address(issuance) == address(0)
                || custody == address(0)
        ) revert ZeroAddress();
        POT = pot;
        ISSUANCE = issuance;
        CUSTODY = custody;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ============ programs ============

    function openProgram(
        IERC20 asset,
        uint8 assetDecimals,
        uint16 discountBps,
        uint64 vestingSeconds,
        uint256 capacity,
        uint64 opensAt,
        uint64 closesAt
    ) external onlyRole(PROGRAM_ROLE) returns (uint64 id) {
        if (address(asset) == address(0)) revert ZeroAddress();
        if (assetDecimals == 0 || assetDecimals > 36) revert InvalidConfig();
        if (vestingSeconds == 0 || capacity == 0) revert InvalidConfig();
        if (closesAt <= opensAt) revert InvalidConfig();
        id = ++programCount;
        _programs[id] = Program({
            asset: asset,
            assetDecimals: assetDecimals,
            discountBps: discountBps,
            vestingSeconds: vestingSeconds,
            capacity: capacity,
            sold: 0,
            opensAt: opensAt,
            closesAt: closesAt,
            exists: true,
            closed: false
        });
        emit ProgramOpened(id, asset, discountBps, vestingSeconds, capacity);
    }

    /// @notice Closes a program to new purchases. **Positions already bought keep vesting and claiming.**
    function closeProgram(uint64 id) external {
        if (!hasRole(PROGRAM_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        Program storage program = _programs[id];
        if (!program.exists) revert UnknownProgram(id);
        program.closed = true;
        emit ProgramClosedEvent(id, msg.sender);
    }

    function setQuote(uint64 programId, Quote calldata quote) external onlyRole(QUOTER_ROLE) {
        if (!_programs[programId].exists) revert UnknownProgram(programId);
        if (quote.referencePrice == 0 || quote.assetPrice == 0) revert InvalidConfig();
        if (quote.expiresAt <= block.timestamp) revert QuoteExpired(quote.expiresAt);
        if (quote.evidenceHash == bytes32(0)) revert InvalidConfig();
        _quotes[programId] = quote;
        emit QuoteSet(programId, quote.referencePrice, quote.assetPrice, quote.expiresAt);
    }

    /// @notice Stops new purchases. Claiming a position already bought is untouched.
    function setSellingPaused(bool value) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert NotAuthorized(msg.sender);
        }
        sellingPaused = value;
        emit SellingPausedSet(value, msg.sender);
    }

    // ============ buying ============

    /// @notice The whole card: the asset lands, the commitment is reserved and the position is created in
    /// one call. Any refusal the issuance controller can raise takes the asset transfer down with it.
    function purchase(uint64 programId, uint256 assetAmount, uint256 minPotOut)
        external
        nonReentrant
        returns (uint256 positionId)
    {
        if (sellingPaused) revert SellingPaused();
        if (assetAmount == 0) revert NothingToBuy();
        Program storage program = _programs[programId];
        if (!program.exists) revert UnknownProgram(programId);
        if (program.closed) revert ProgramClosed(programId);
        if (block.timestamp < program.opensAt) revert ProgramNotOpenYet(program.opensAt);
        if (block.timestamp >= program.closesAt) revert ProgramExpired(program.closesAt);

        Quote memory quote = _quotes[programId];
        if (quote.referencePrice == 0) revert NoQuote(programId);
        if (block.timestamp >= quote.expiresAt) revert QuoteExpired(quote.expiresAt);

        (uint256 valueIn, uint256 bondPrice, uint256 potOut) = _price(program, quote, assetAmount);
        if (potOut < minPotOut) revert BelowMinimum(potOut, minPotOut);
        if (potOut == 0) revert NothingToBuy();
        uint256 wouldBe = program.sold + potOut;
        if (wouldBe > program.capacity) revert CapacityExceeded(wouldBe, program.capacity);

        // The asset moves first, so a refusal from the issuance controller below takes it back with it.
        program.asset.safeTransferFrom(msg.sender, CUSTODY, assetAmount);

        // The month is the issuance controller's to take from the calendar, not the buyer's to name.
        uint256 commitmentId = ISSUANCE.commit(
            IssuanceController.IssuanceInput({
                eligibleExternalAssetsIn: valueIn,
                additionalApprovedExternalAssetsOut: 0,
                newCommitments: potOut,
                beneficiary: msg.sender,
                referencePrice: quote.referencePrice,
                observationWindow: quote.observationWindow,
                evidenceHash: quote.evidenceHash
            })
        );

        program.sold = wouldBe;
        positionId = ++positionCount;
        _positions[positionId] = Position({
            programId: programId,
            owner: msg.sender,
            assetIn: assetAmount,
            potCommitted: potOut,
            claimed: 0,
            start: uint64(block.timestamp),
            end: uint64(block.timestamp) + program.vestingSeconds,
            commitmentId: commitmentId
        });
        emit Purchased(positionId, programId, msg.sender, assetAmount, valueIn, bondPrice, potOut, commitmentId);
    }

    /// @dev Its own frame, and it asks `IssuanceController` for the floor rather than computing it a second
    /// way: both the floor and the reference are anchored to `b`, and `b` is that contract's subject.
    function _price(Program storage program, Quote memory quote, uint256 assetAmount)
        internal
        view
        returns (uint256 valueIn, uint256 bondPrice, uint256 potOut)
    {
        valueIn = (assetAmount * quote.assetPrice) / (10 ** program.assetDecimals);
        uint256 b = ISSUANCE.backing(ISSUANCE.base(), POT.completeSupply());
        bondPrice = ISSUANCE.bondFloor(quote.referencePrice, program.discountBps, b);
        potOut = (valueIn * SCALE) / bondPrice;
    }

    // ============ vesting ============

    /// @notice Linear from the purchase to the end of the program's vesting period.
    /// @dev The source gives a **length** — 7 to 30 days, and calls even that unverified — and does not give
    /// a shape. Linear is this card's choice, stated here so a later decision to use a cliff changes one
    /// function rather than an assumption buried in three.
    function vestedOf(uint256 id) public view returns (uint256) {
        Position memory p = _positions[id];
        if (p.potCommitted == 0) return 0;
        if (block.timestamp >= p.end) return p.potCommitted;
        // No floor at the start is needed: `start` is this block at purchase, and at equality the numerator
        // is zero anyway. A guard that cannot be reached is not kept.
        return (p.potCommitted * (block.timestamp - p.start)) / (p.end - p.start);
    }

    function claimableOf(uint256 id) public view returns (uint256) {
        return vestedOf(id) - _positions[id].claimed;
    }

    /// @notice Pushes whatever has vested to the position's **owner**. Anybody may trigger it; nobody can
    /// redirect it. The `$POT` is minted through the issuance controller, like every other atom.
    function claim(uint256 id) external nonReentrant returns (uint256 amount) {
        Position storage p = _positions[id];
        if (p.potCommitted == 0) revert UnknownPosition(id);
        amount = vestedOf(id) - p.claimed;
        if (amount == 0) revert NothingVested(id);
        p.claimed += amount;
        ISSUANCE.mintTo(p.commitmentId, p.owner, amount);
        emit Claimed(id, p.owner, amount, p.claimed);
    }

    // ============ views ============

    function programOf(uint64 id) external view returns (Program memory) {
        return _programs[id];
    }

    function quoteOf(uint64 id) external view returns (Quote memory) {
        return _quotes[id];
    }

    function positionOf(uint256 id) external view returns (Position memory) {
        return _positions[id];
    }
}
