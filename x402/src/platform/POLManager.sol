// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MarketLiquidityVault} from "./MarketLiquidityVault.sol";
import {IPositionManager} from "./interfaces/IPositionManager.sol";
import {IUniswapV3FactoryLike, IUniswapV3PoolLike} from "./interfaces/IUniswapV3.sol";

/// @title POLManager: the only thing that may operate the protocol's own liquidity.
/// @notice One frozen set of initial pool parameters, one position, and four operations — open, add, take out,
/// collect — every one of which returns the result to the vault. The recipient is never a parameter.
/// @dev The guardian can stop opening, adding and migrating; it can never stop a collection or a withdrawal,
/// because a guardian must not be able to trap the protocol's own assets. No role can swap, and no role can send
/// a pool asset anywhere but into the frozen position manager for liquidity (P3-POL-CONTRACT section 3).
contract POLManager is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint128 internal constant MAX_UINT128 = type(uint128).max;
    /// @dev The venue's tick range.
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = 887272;

    struct PoolTerms {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0;
        uint256 amount1;
        uint256 amount0Min;
        uint256 amount1Min;
        /// @notice The price the pool starts at if this manager creates it: the initial pool price V0.4 requires to
        /// be disclosed separately from the sale's unit price, as the venue stores it (Q64.96).
        uint160 sqrtPriceX96;
        /// @notice The band the pool's price must be inside when the position opens. Anyone can create the pool
        /// first, at any price, and a pool with nothing in it can be moved anywhere for free; outside this band the
        /// open is refused rather than placing the protocol's assets at a price somebody else chose.
        uint160 sqrtPriceMinX96;
        uint160 sqrtPriceMaxX96;
        /// @notice How many observations the pool keeps once the position is open (0 or 1 leaves it as it is).
        /// The price oracle reads windows from this buffer before it falls back to its own checkpoints.
        uint16 observationCardinalityNext;
        /// @dev The hash of the published pool parameters these figures come from.
        bytes32 termsHash;
    }

    error ZeroAddress();
    error InvalidTerms();
    error TermsNotFrozen();
    error TermsAlreadyFrozen();
    error PositionAlreadyOpen(uint256 tokenId);
    error NoPosition();
    error NothingToDo();
    error PoolPriceOutOfBounds(uint160 sqrtPriceX96, uint160 min, uint160 max);

    event PoolTermsFrozen(
        bytes32 indexed termsHash, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper
    );
    event PoolReady(address indexed pool, uint160 sqrtPriceX96, uint16 observationCardinalityNext);
    event PositionOpened(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event LiquidityIncreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event LiquidityDecreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event FeesCollected(uint256 indexed tokenId, uint256 amount0, uint256 amount1);
    event PositionMigrated(uint256 indexed tokenId, address indexed to);

    IPositionManager public immutable POSITION_MANAGER;
    MarketLiquidityVault public immutable VAULT;

    PoolTerms internal _terms;
    bool public termsFrozen;
    /// @notice The protocol's position at the venue; 0 until it is opened, and 0 again after a migration.
    uint256 public positionId;
    /// @notice The pool the position was opened in; zero until then.
    address public pool;

    constructor(address timelock, address guardian, MarketLiquidityVault vault) {
        if (timelock == address(0) || guardian == address(0) || address(vault) == address(0)) revert ZeroAddress();
        VAULT = vault;
        POSITION_MANAGER = vault.POSITION_MANAGER();
        _grantRole(DEFAULT_ADMIN_ROLE, timelock);
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    // ============ terms ============

    /// @notice Fixes the initial pool parameters for good. A different pool is a different manager.
    /// @dev Everything the venue would refuse at the open is refused here instead, while it can still be fixed: a
    /// fee tier the factory has not enabled, ticks off its spacing or outside its range, and a price band that does
    /// not contain the initial price.
    function freezePoolTerms(PoolTerms calldata terms) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (termsFrozen) revert TermsAlreadyFrozen();
        if (terms.token0 != address(VAULT.TOKEN0()) || terms.token1 != address(VAULT.TOKEN1())) revert InvalidTerms();
        if (terms.tickLower >= terms.tickUpper) revert InvalidTerms();
        if (terms.tickLower < MIN_TICK || terms.tickUpper > MAX_TICK) revert InvalidTerms();
        int24 spacing = IUniswapV3FactoryLike(POSITION_MANAGER.factory()).feeAmountTickSpacing(terms.fee);
        if (spacing <= 0 || terms.tickLower % spacing != 0 || terms.tickUpper % spacing != 0) revert InvalidTerms();
        if (terms.amount0 == 0 && terms.amount1 == 0) revert InvalidTerms();
        if (terms.amount0Min > terms.amount0 || terms.amount1Min > terms.amount1) revert InvalidTerms();
        if (terms.sqrtPriceMinX96 == 0 || terms.sqrtPriceMinX96 > terms.sqrtPriceX96) revert InvalidTerms();
        if (terms.sqrtPriceX96 > terms.sqrtPriceMaxX96) revert InvalidTerms();
        if (terms.termsHash == bytes32(0)) revert InvalidTerms();
        _terms = terms;
        termsFrozen = true;
        emit PoolTermsFrozen(terms.termsHash, terms.token0, terms.token1, terms.fee, terms.tickLower, terms.tickUpper);
    }

    function terms() external view returns (PoolTerms memory) {
        return _terms;
    }

    // ============ operations ============

    /// @notice Opens the protocol's position with exactly the frozen parameters. Once.
    /// @dev Creates the pool at the frozen price if nobody has, then refuses unless the pool's price is inside the
    /// frozen band whoever created it: the check is on the price the assets would actually be placed at.
    function openInitialPosition(uint256 deadline)
        external
        nonReentrant
        onlyRole(DEFAULT_ADMIN_ROLE)
        whenNotPaused
        returns (uint256 tokenId)
    {
        if (!termsFrozen) revert TermsNotFrozen();
        if (positionId != 0) revert PositionAlreadyOpen(positionId);
        PoolTerms memory t = _terms;
        _readyPool(t);
        _take(t.amount0, t.amount1);
        uint128 liquidity;
        uint256 amount0;
        uint256 amount1;
        (tokenId, liquidity, amount0, amount1) = POSITION_MANAGER.mint(
            IPositionManager.MintParams({
                token0: t.token0,
                token1: t.token1,
                fee: t.fee,
                tickLower: t.tickLower,
                tickUpper: t.tickUpper,
                amount0Desired: t.amount0,
                amount1Desired: t.amount1,
                amount0Min: t.amount0Min,
                amount1Min: t.amount1Min,
                // Not a parameter: the position belongs to the vault, always.
                recipient: address(VAULT),
                deadline: deadline
            })
        );
        positionId = tokenId;
        _settleUp();
        emit PositionOpened(tokenId, liquidity, amount0, amount1);
    }

    /// @notice Adds to the position from the vault's own balances.
    function increaseLiquidity(
        uint256 amount0,
        uint256 amount1,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused returns (uint128 liquidity) {
        uint256 id = _position();
        if (amount0 == 0 && amount1 == 0) revert NothingToDo();
        _take(amount0, amount1);
        uint256 used0;
        uint256 used1;
        (liquidity, used0, used1) = POSITION_MANAGER.increaseLiquidity(
            IPositionManager.IncreaseLiquidityParams({
                tokenId: id,
                amount0Desired: amount0,
                amount1Desired: amount1,
                amount0Min: amount0Min,
                amount1Min: amount1Min,
                deadline: deadline
            })
        );
        _settleUp();
        emit LiquidityIncreased(id, liquidity, used0, used1);
    }

    /// @notice Takes liquidity out and collects it to the vault in the same call. Never paused: a guardian must
    /// not be able to trap the protocol's own assets.
    function decreaseLiquidity(uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)
        external
        nonReentrant
        onlyRole(DEFAULT_ADMIN_ROLE)
        returns (uint256 amount0, uint256 amount1)
    {
        uint256 id = _position();
        if (liquidity == 0) revert NothingToDo();
        POSITION_MANAGER.decreaseLiquidity(
            IPositionManager.DecreaseLiquidityParams({
                tokenId: id, liquidity: liquidity, amount0Min: amount0Min, amount1Min: amount1Min, deadline: deadline
            })
        );
        (amount0, amount1) = _collect(id);
        emit LiquidityDecreased(id, liquidity, amount0, amount1);
    }

    /// @notice Collects what the position owes to the vault. Permissionless and never paused: the recipient is
    /// fixed, so there is nothing to gain by calling it and nothing to lose by anyone calling it.
    function collectFees() external nonReentrant returns (uint256 amount0, uint256 amount1) {
        uint256 id = _position();
        (amount0, amount1) = _collect(id);
        emit FeesCollected(id, amount0, amount1);
    }

    /// @notice Hands the position to another vault when the venue changes; the Timelock's delay is the notice.
    function migratePosition(address to) external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused {
        uint256 id = _position();
        positionId = 0;
        VAULT.transferPosition(to, id);
        emit PositionMigrated(id, to);
    }

    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ============ internals ============

    function _readyPool(PoolTerms memory t) internal {
        address p = POSITION_MANAGER.createAndInitializePoolIfNecessary(t.token0, t.token1, t.fee, t.sqrtPriceX96);
        (uint160 price,,,,,,) = IUniswapV3PoolLike(p).slot0();
        if (price < t.sqrtPriceMinX96 || price > t.sqrtPriceMaxX96) {
            revert PoolPriceOutOfBounds(price, t.sqrtPriceMinX96, t.sqrtPriceMaxX96);
        }
        if (t.observationCardinalityNext > 1) {
            IUniswapV3PoolLike(p).increaseObservationCardinalityNext(t.observationCardinalityNext);
        }
        pool = p;
        emit PoolReady(p, price, t.observationCardinalityNext);
    }

    function _position() internal view returns (uint256 id) {
        id = positionId;
        if (id == 0) revert NoPosition();
    }

    /// @dev The venue pulls from whoever calls it, so the manager holds the assets for the length of one call:
    /// it takes exactly what the operation asks for and approves only the frozen venue.
    function _take(uint256 amount0, uint256 amount1) internal {
        if (amount0 > 0) {
            VAULT.sendToManager(IERC20(_terms.token0), amount0);
            IERC20(_terms.token0).forceApprove(address(POSITION_MANAGER), amount0);
        }
        if (amount1 > 0) {
            VAULT.sendToManager(IERC20(_terms.token1), amount1);
            IERC20(_terms.token1).forceApprove(address(POSITION_MANAGER), amount1);
        }
    }

    /// @dev Nothing is left behind: whatever the venue did not take goes straight back to the vault, and no
    /// approval is left standing for it to pull later.
    function _settleUp() internal {
        _returnRemainder(IERC20(_terms.token0));
        _returnRemainder(IERC20(_terms.token1));
    }

    function _returnRemainder(IERC20 token) internal {
        token.forceApprove(address(POSITION_MANAGER), 0);
        uint256 left = token.balanceOf(address(this));
        if (left > 0) token.safeTransfer(address(VAULT), left);
    }

    function _collect(uint256 id) internal returns (uint256 amount0, uint256 amount1) {
        (amount0, amount1) = POSITION_MANAGER.collect(
            IPositionManager.CollectParams({
                tokenId: id,
                // Not a parameter: everything the position owes goes to the vault.
                recipient: address(VAULT),
                amount0Max: MAX_UINT128,
                amount1Max: MAX_UINT128
            })
        );
    }
}
