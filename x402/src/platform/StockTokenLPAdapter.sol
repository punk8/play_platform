// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IStrategyAdapter} from "./interfaces/IStrategyAdapter.sol";
import {IStockTokenVenue, IStockTokenOracle} from "./interfaces/IStockTokenVenue.sol";

/// @title StockTokenLPAdapter: the first adapter of V0.4 page 23.
/// @notice Buys into a Stock Token / settlement-asset pool, collects the pool's fees, and leaves — nothing
/// else. One venue, one instrument, one caller.
/// @dev **It cannot borrow.** `debtValue()` returns a literal zero because there is no code path in this
/// contract that could create a debt: no borrow call, no flash loan, no collateral. The source's
/// "leverage = 0" is expressed
/// the way `$PLAY`'s supply cap is — as an absence, not as a limit somebody could raise.
contract StockTokenLPAdapter is IStrategyAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error OnlyManager();
    error NothingToEnter();
    error InvalidShare(uint16 shareBps);

    event Entered(uint256 amount, uint256 liquidity);
    event Exited(uint256 shareBps, uint256 liquidity, uint256 proceeds, uint256 fees);

    uint256 public constant BPS = 10_000;

    address public immutable MANAGER;
    IERC20 internal immutable _ASSET;
    bytes32 internal immutable _UNDERLYING;
    IStockTokenVenue public immutable VENUE;
    IStockTokenOracle public immutable ORACLE;

    /// @notice Venue liquidity units currently held. Not a valuation.
    uint256 public liquidity;

    constructor(address manager, IERC20 asset_, bytes32 underlying_, IStockTokenVenue venue, IStockTokenOracle oracle) {
        if (
            manager == address(0) || address(asset_) == address(0) || underlying_ == bytes32(0)
                || address(venue) == address(0) || address(oracle) == address(0)
        ) revert ZeroAddress();
        MANAGER = manager;
        _ASSET = asset_;
        _UNDERLYING = underlying_;
        VENUE = venue;
        ORACLE = oracle;
    }

    modifier onlyManager() {
        if (msg.sender != MANAGER) revert OnlyManager();
        _;
    }

    function underlying() external view returns (bytes32) {
        return _UNDERLYING;
    }

    function asset() external view returns (IERC20) {
        return _ASSET;
    }

    function positionValue() public view returns (uint256) {
        return VENUE.valueOf(liquidity);
    }

    /// @dev A literal zero. See the contract note: there is no path here that could create a debt.
    function debtValue() external pure returns (uint256) {
        return 0;
    }

    function health() external view returns (Health memory) {
        (uint256 value, bool valid) = ORACLE.price();
        (uint256 multiplier, bool included) = ORACLE.corporateMultiplier();
        return Health({
            assetValid: ORACLE.assetValid(),
            venueValid: ORACLE.venueValid(),
            priceValid: valid,
            halted: ORACLE.halted(),
            oraclePrice: value,
            poolPrice: ORACLE.poolPrice(),
            corporateMultiplier: multiplier,
            oracleIncludesMultiplier: included
        });
    }

    function exitQuote() external view returns (bool routable, uint256 proceeds) {
        return VENUE.quoteRemove(liquidity);
    }

    /// @notice Puts what the manager just sent to work, and hands back anything the venue would not take.
    /// @dev Only the manager's own ticket moves: what the venue took is measured from this call's balance change, and
    /// exactly the unused rest of the ticket goes back. A token somebody sent here on their own is neither spent nor
    /// returned, because counting it either way would make the manager's balance check refuse, and a stranger's
    /// transfer must not be able to stop the manager from acting.
    function enter(uint256 amount, uint256 minPositionValue) external onlyManager returns (uint256 spent) {
        uint256 held = _ASSET.balanceOf(address(this));
        if (held == 0 || amount == 0) revert NothingToEnter();
        uint256 use = amount < held ? amount : held;
        _ASSET.forceApprove(address(VENUE), use);
        uint256 minted = VENUE.addLiquidity(use, minPositionValue);
        liquidity += minted;
        _ASSET.forceApprove(address(VENUE), 0);

        // What the venue kept, net of anything it handed back in the same call. The manager checks its own balance
        // against this; it does not take the report on trust.
        spent = held - _ASSET.balanceOf(address(this));
        uint256 unused = amount - spent;
        if (unused != 0) _ASSET.safeTransfer(MANAGER, unused);
        emit Entered(spent, minted);
    }

    /// @notice Leaves `shareBps` of the position. No gate of any kind: the manager decides when to leave, and
    /// the conditions that stop new risk must never stop this.
    function exit(uint256 shareBps, uint256 minProceeds)
        external
        onlyManager
        returns (uint256 proceeds, uint256 executionCosts, uint256 feesCollected)
    {
        if (shareBps == 0 || shareBps > BPS) revert InvalidShare(uint16(shareBps));
        uint256 units = (liquidity * shareBps) / BPS;
        uint256 before = _ASSET.balanceOf(address(this));
        uint256 fees = VENUE.collectFees();
        (, uint256 costs) = VENUE.removeLiquidity(units, minProceeds);
        liquidity -= units;
        executionCosts = costs;

        // The pool's fees arrive in the same asset and in the same transfer, so they are **already inside**
        // `proceeds`. `feesNotAlreadyIncluded` is therefore zero here, and reporting it any other way would
        // book the same money twice in the manager's identity. The term exists for a venue that settles fees
        // somewhere else; this one does not.
        feesCollected = 0;
        // Exactly what this exit brought in, measured, and nothing else: sweeping the whole balance would carry a
        // stranger's transfer along with it, the manager's balance check would refuse the exit, and a leaving that
        // a one-token transfer can stop is a trapped position.
        // The venue's own figures are not needed for it, and a venue that misreported them must not be able to
        // trap the exit either.
        proceeds = _ASSET.balanceOf(address(this)) - before;
        if (proceeds != 0) _ASSET.safeTransfer(MANAGER, proceeds);
        emit Exited(shareBps, units, proceeds, fees);
    }
}
