// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IStockTokenVenue} from "../interfaces/IStockTokenVenue.sol";
import {IPositionManager} from "../interfaces/IPositionManager.sol";
import {ISwapRouter02Like, IUniswapV3PoolLike} from "../interfaces/IUniswapV3.sol";
import {TickPrice} from "../lib/TickPrice.sol";
import {PositionMath} from "../lib/PositionMath.sol";
import {ChainlinkStockTokenOracle} from "../oracles/ChainlinkStockTokenOracle.sol";

/// @title UniswapV3StockTokenVenue: one full-range Stock Token / settlement position on the venue's own pool.
/// @notice The venue a `StockTokenLPAdapter` trades on (P3-STRATEGY-CONTRACT section 2): it turns the settlement
/// asset it is handed into a Stock Token / settlement position on the Uniswap V3 pool, collects the pool's fees, and
/// turns the position back into the settlement asset. It holds one position, for one adapter, and nothing else.
/// @dev Entering and leaving are deliberately not symmetric, as the strategy rules are:
/// - **Entering** is priced against the Chainlink feed. It refuses unless the feed is current and the token is
///   trading, refuses while the pool's spot price is more than `MAX_SLIPPAGE_BPS` from the feed (a pool being moved
///   is not one to deposit into), and bounds the swap that buys the stock side by the same margin.
/// - **Leaving** never waits on the feed: a closed market, a stale feed or an issuer pause bars new risk and must
///   never trap an exit. The caller's `minProceeds` is the bound, and the costs are measured against the last price
///   the feed published, for the ledger's execution-cost line.
/// Liquidity units are the position's V3 liquidity. The position is full range, so its value splits evenly between
/// the two sides at any price and a deposit swaps half; what the pool does not take is swapped back or returned the
/// same call, and this contract keeps no balance between calls.
contract UniswapV3StockTokenVenue is IStockTokenVenue, IERC721Receiver, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 internal constant ONE = 1e18;
    uint128 internal constant MAX_UINT128 = type(uint128).max;

    struct Config {
        address adapter;
        IPositionManager positionManager;
        ISwapRouter02Like router;
        IERC20 asset;
        IERC20 stock;
        uint24 fee;
        ChainlinkStockTokenOracle oracle;
        uint16 maxSlippageBps;
    }

    error ZeroAddress();
    error InvalidConfig();
    error OnlyAdapter(address caller);
    error NothingToAdd();
    error PoolOffOracle(uint256 poolAtoms, uint256 oracleAtoms);
    error BelowMinimum(uint256 got, uint256 minimum);
    error NoPosition();
    error NotThePositionManager(address sender);

    event Added(uint256 assetIn, uint128 liquidity, uint256 assetReturned);
    event Removed(uint128 liquidity, uint256 proceeds, uint256 executionCosts);
    event FeesCollected(uint256 fees);

    address public immutable ADAPTER;
    IPositionManager public immutable POSITION_MANAGER;
    ISwapRouter02Like public immutable ROUTER;
    IERC20 public immutable ASSET;
    IERC20 public immutable STOCK;
    uint24 public immutable FEE;
    ChainlinkStockTokenOracle public immutable ORACLE;
    uint16 public immutable MAX_SLIPPAGE_BPS;
    int24 public immutable TICK_LOWER;
    int24 public immutable TICK_UPPER;
    bool internal immutable _STOCK_IS_TOKEN0;

    uint256 public positionId;

    constructor(Config memory c) {
        if (
            c.adapter == address(0) || address(c.positionManager) == address(0) || address(c.router) == address(0)
                || address(c.asset) == address(0) || address(c.stock) == address(0) || address(c.oracle) == address(0)
        ) revert ZeroAddress();
        if (c.maxSlippageBps == 0 || c.maxSlippageBps > BPS) revert InvalidConfig();
        if (c.oracle.TOKEN() != address(c.stock) || c.oracle.UNIT() != address(c.asset) || c.oracle.FEE() != c.fee) {
            revert InvalidConfig();
        }
        if (address(c.oracle.FACTORY()) != c.positionManager.factory()) revert InvalidConfig();
        int24 spacing = c.oracle.FACTORY().feeAmountTickSpacing(c.fee);
        ADAPTER = c.adapter;
        POSITION_MANAGER = c.positionManager;
        ROUTER = c.router;
        ASSET = c.asset;
        STOCK = c.stock;
        FEE = c.fee;
        ORACLE = c.oracle;
        MAX_SLIPPAGE_BPS = c.maxSlippageBps;
        // The widest range the tier allows: the position's value is split evenly at every price.
        TICK_LOWER = -(TickPrice.MAX_TICK / spacing) * spacing;
        TICK_UPPER = (TickPrice.MAX_TICK / spacing) * spacing;
        _STOCK_IS_TOKEN0 = address(c.stock) < address(c.asset);
    }

    modifier onlyAdapter() {
        if (msg.sender != ADAPTER) revert OnlyAdapter(msg.sender);
        _;
    }

    // ============ IStockTokenVenue ============

    function addLiquidity(uint256 amountAsset, uint256 minPositionValue)
        external
        nonReentrant
        onlyAdapter
        returns (uint256 liquidity)
    {
        if (amountAsset < 2) revert NothingToAdd();
        uint256 oracleAtoms = ORACLE.unitAtomsPerToken(); // reverts unless current and trading
        _requirePoolNearOracle(oracleAtoms);
        ASSET.safeTransferFrom(msg.sender, address(this), amountAsset);

        uint256 half = amountAsset / 2;
        uint256 stockIn = _swap(ASSET, STOCK, half, _stockFor(half, oracleAtoms));
        liquidity = _deposit(stockIn, amountAsset - half);

        // Nothing stays here: stock the pool did not take goes back to the settlement asset, and the settlement
        // asset left over goes back to the adapter, which hands it back to the manager in the same call.
        uint256 stockLeft = STOCK.balanceOf(address(this));
        if (stockLeft != 0) _swap(STOCK, ASSET, stockLeft, _assetFor(stockLeft, oracleAtoms));
        uint256 assetLeft = ASSET.balanceOf(address(this));
        if (assetLeft != 0) ASSET.safeTransfer(msg.sender, assetLeft);

        uint256 value = _valueAt(uint128(liquidity), oracleAtoms);
        if (value < minPositionValue) revert BelowMinimum(value, minPositionValue);
        emit Added(amountAsset, uint128(liquidity), assetLeft);
    }

    function removeLiquidity(uint256 liquidity, uint256 minProceeds)
        external
        nonReentrant
        onlyAdapter
        returns (uint256 proceeds, uint256 executionCosts)
    {
        uint256 id = _position();
        if (liquidity != 0) {
            POSITION_MANAGER.decreaseLiquidity(
                IPositionManager.DecreaseLiquidityParams({
                    tokenId: id, liquidity: uint128(liquidity), amount0Min: 0, amount1Min: 0, deadline: block.timestamp
                })
            );
        }
        (uint256 stockOut, uint256 assetDirect) = _collectAll(id);
        // Never gated on the feed; the caller's minimum is the bound on the whole exit.
        uint256 fetched = stockOut != 0 ? _swap(STOCK, ASSET, stockOut, 0) : 0;
        proceeds = assetDirect + fetched;
        if (proceeds < minProceeds) revert BelowMinimum(proceeds, minProceeds);
        executionCosts = _costAgainstLastPrice(stockOut, fetched);
        if (proceeds != 0) ASSET.safeTransfer(msg.sender, proceeds);
        emit Removed(uint128(liquidity), proceeds, executionCosts);
    }

    /// @notice Sweeps the position's fees, the stock side turned into the settlement asset, to the adapter.
    function collectFees() external nonReentrant onlyAdapter returns (uint256 fees) {
        if (positionId == 0) return 0;
        (uint256 stockFee, uint256 assetFee) = _collectAll(positionId);
        fees = assetFee;
        if (stockFee != 0) fees += _swap(STOCK, ASSET, stockFee, 0);
        if (fees != 0) ASSET.safeTransfer(msg.sender, fees);
        emit FeesCollected(fees);
    }

    /// @notice What `liquidity` of the position is worth at the last price the feed published, in settlement atoms.
    function valueOf(uint256 liquidity) public view returns (uint256) {
        if (liquidity == 0) return 0;
        (uint256 oracleAtoms,) = ORACLE.lastUnitAtomsPerToken();
        return _valueAt(uint128(liquidity), oracleAtoms);
    }

    /// @notice What removing `liquidity` would return at the pool as it stands: the settlement side as it is, and
    /// the stock side sold into the pool's current liquidity at its fee. An estimate: a sale that crosses an
    /// initialized tick meets different liquidity on the far side.
    function quoteRemove(uint256 liquidity) external view returns (bool routable, uint256 proceeds) {
        address p = ORACLE.pool();
        if (p == address(0)) return (false, 0);
        uint128 poolLiquidity = IUniswapV3PoolLike(p).liquidity();
        if (poolLiquidity == 0) return (false, 0);
        routable = true;
        if (liquidity == 0) return (true, 0);
        (uint160 sqrtP,,,,,,) = IUniswapV3PoolLike(p).slot0();
        (uint256 stockAmount, uint256 assetAmount) = _amountsAt(sqrtP, uint128(liquidity));
        uint256 sold = _STOCK_IS_TOKEN0
            ? PositionMath.sellToken0(sqrtP, poolLiquidity, stockAmount, FEE)
            : PositionMath.sellToken1(sqrtP, poolLiquidity, stockAmount, FEE);
        proceeds = assetAmount + sold;
    }

    /// @notice Accepts the position its own position manager mints to it, and nothing from anywhere else. The venue's
    /// manager mints without the receiver check today; a safe mint, or a position handed over, must still land.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(POSITION_MANAGER)) revert NotThePositionManager(msg.sender);
        return IERC721Receiver.onERC721Received.selector;
    }

    // ============ internals ============

    function _position() internal view returns (uint256 id) {
        id = positionId;
        if (id == 0) revert NoPosition();
    }

    function _deposit(uint256 stockAmount, uint256 assetAmount) internal returns (uint128 liquidity) {
        (address t0, address t1) =
            _STOCK_IS_TOKEN0 ? (address(STOCK), address(ASSET)) : (address(ASSET), address(STOCK));
        (uint256 a0, uint256 a1) = _STOCK_IS_TOKEN0 ? (stockAmount, assetAmount) : (assetAmount, stockAmount);
        STOCK.forceApprove(address(POSITION_MANAGER), stockAmount);
        ASSET.forceApprove(address(POSITION_MANAGER), assetAmount);
        if (positionId == 0) {
            uint256 id;
            (id, liquidity,,) = POSITION_MANAGER.mint(
                IPositionManager.MintParams({
                    token0: t0,
                    token1: t1,
                    fee: FEE,
                    tickLower: TICK_LOWER,
                    tickUpper: TICK_UPPER,
                    amount0Desired: a0,
                    amount1Desired: a1,
                    amount0Min: 0,
                    amount1Min: 0,
                    recipient: address(this),
                    deadline: block.timestamp
                })
            );
            positionId = id;
        } else {
            (liquidity,,) = POSITION_MANAGER.increaseLiquidity(
                IPositionManager.IncreaseLiquidityParams({
                    tokenId: positionId,
                    amount0Desired: a0,
                    amount1Desired: a1,
                    amount0Min: 0,
                    amount1Min: 0,
                    deadline: block.timestamp
                })
            );
        }
        STOCK.forceApprove(address(POSITION_MANAGER), 0);
        ASSET.forceApprove(address(POSITION_MANAGER), 0);
    }

    function _collectAll(uint256 id) internal returns (uint256 stockOut, uint256 assetOut) {
        (uint256 c0, uint256 c1) = POSITION_MANAGER.collect(
            IPositionManager.CollectParams({
                tokenId: id, recipient: address(this), amount0Max: MAX_UINT128, amount1Max: MAX_UINT128
            })
        );
        (stockOut, assetOut) = _STOCK_IS_TOKEN0 ? (c0, c1) : (c1, c0);
    }

    function _swap(IERC20 tokenIn, IERC20 tokenOut, uint256 amountIn, uint256 minOut) internal returns (uint256 out) {
        tokenIn.forceApprove(address(ROUTER), amountIn);
        out = ROUTER.exactInput(
            ISwapRouter02Like.ExactInputParams({
                path: abi.encodePacked(address(tokenIn), FEE, address(tokenOut)),
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut
            })
        );
        tokenIn.forceApprove(address(ROUTER), 0);
    }

    /// @dev The least stock `assetIn` may buy: its value at the feed, less the slippage margin.
    function _stockFor(uint256 assetIn, uint256 oracleAtoms) internal view returns (uint256) {
        return Math.mulDiv(assetIn, ONE * (BPS - MAX_SLIPPAGE_BPS), oracleAtoms * BPS);
    }

    /// @dev The least settlement asset `stockIn` may fetch: its value at the feed, less the slippage margin.
    function _assetFor(uint256 stockIn, uint256 oracleAtoms) internal view returns (uint256) {
        return Math.mulDiv(stockIn, oracleAtoms * (BPS - MAX_SLIPPAGE_BPS), ONE * BPS);
    }

    function _requirePoolNearOracle(uint256 oracleAtoms) internal view {
        (, int24 tick,,,,,) = IUniswapV3PoolLike(ORACLE.pool()).slot0();
        uint256 poolAtoms = TickPrice.quoteAtTick(tick, ONE, address(STOCK), address(ASSET));
        uint256 gap = poolAtoms > oracleAtoms ? poolAtoms - oracleAtoms : oracleAtoms - poolAtoms;
        if (gap * BPS > oracleAtoms * MAX_SLIPPAGE_BPS) revert PoolOffOracle(poolAtoms, oracleAtoms);
    }

    function _amountsAt(uint160 sqrtP, uint128 liquidity)
        internal
        view
        returns (uint256 stockAmount, uint256 assetAmount)
    {
        (uint256 a0, uint256 a1) = PositionMath.amountsForLiquidity(
            sqrtP, TickPrice.sqrtPriceX96(TICK_LOWER), TickPrice.sqrtPriceX96(TICK_UPPER), liquidity
        );
        (stockAmount, assetAmount) = _STOCK_IS_TOKEN0 ? (a0, a1) : (a1, a0);
    }

    /// @dev The position's value with both sides priced at `oracleAtoms`, and the pool's square-root price taken at
    /// that same price, so a pool moved away from the feed does not move the valuation.
    function _valueAt(uint128 liquidity, uint256 oracleAtoms) internal view returns (uint256) {
        uint160 sqrtP = _STOCK_IS_TOKEN0
            ? PositionMath.sqrtPriceFromPrice(oracleAtoms)
            : PositionMath.sqrtPriceFromPrice(Math.mulDiv(ONE, ONE, oracleAtoms));
        (uint256 stockAmount, uint256 assetAmount) = _amountsAt(sqrtP, liquidity);
        return assetAmount + Math.mulDiv(stockAmount, oracleAtoms, ONE);
    }

    /// @dev What selling the stock side cost against the last published price: its value at the feed, less what the
    /// sale fetched. Zero when the sale did better than the feed, or when the feed has never published.
    function _costAgainstLastPrice(uint256 stockSold, uint256 fetched) internal view returns (uint256) {
        if (stockSold == 0) return 0;
        try ORACLE.lastUnitAtomsPerToken() returns (uint256 oracleAtoms, uint64) {
            uint256 fair = Math.mulDiv(stockSold, oracleAtoms, ONE);
            return fair > fetched ? fair - fetched : 0;
        } catch {
            return 0;
        }
    }
}
