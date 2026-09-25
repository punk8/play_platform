// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IStockTokenVenue, IStockTokenOracle} from "../../../src/platform/interfaces/IStockTokenVenue.sol";
import {IStrategyAdapter} from "../../../src/platform/interfaces/IStrategyAdapter.sol";

/// @dev A stand-in for a Stock Token / settlement-asset pool. There is no such venue on Robinhood testnet,
/// so every behaviour the adapter has to survive — a haircut on the way out, execution costs, accrued fees,
/// no route at all — is something this contract can be told to do.
contract MockVenue is IStockTokenVenue {
    using SafeERC20 for IERC20;

    IERC20 public immutable ASSET;

    uint256 public totalLiquidity;
    /// @notice Liquidity units minted per whole unit of asset, at 1e18. 1e18 means one for one.
    uint256 public rate = 1e18;
    /// @notice What a unit of liquidity is worth on the way out, at 1e18 of the mint rate.
    uint256 public exitFactor = 1e18;
    uint256 public executionCostBps;
    uint256 public pendingFees;
    bool public routable = true;
    bool public refuseSome;

    constructor(IERC20 asset) {
        ASSET = asset;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function setExitFactor(uint256 f) external {
        exitFactor = f;
    }

    function setExecutionCostBps(uint256 b) external {
        executionCostBps = b;
    }

    function setRoutable(bool r) external {
        routable = r;
    }

    function setRefuseSome(bool r) external {
        refuseSome = r;
    }

    function accrueFees(uint256 amount) external {
        pendingFees += amount;
    }

    function addLiquidity(uint256 amountAsset, uint256 minPositionValue) external returns (uint256) {
        uint256 take = refuseSome ? amountAsset / 2 : amountAsset;
        ASSET.safeTransferFrom(msg.sender, address(this), take);
        uint256 minted = (take * rate) / 1e18;
        require(valueOf(minted) >= minPositionValue, "min position");
        totalLiquidity += minted;
        return minted;
    }

    function removeLiquidity(uint256 liquidity, uint256 minProceeds) external returns (uint256, uint256) {
        uint256 gross = (liquidity * 1e18 * exitFactor) / (rate * 1e18);
        uint256 costs = (gross * executionCostBps) / 10_000;
        uint256 net = gross - costs;
        require(net >= minProceeds, "min proceeds");
        totalLiquidity -= liquidity;
        ASSET.safeTransfer(msg.sender, net);
        return (net, costs);
    }

    function collectFees() external returns (uint256 fees) {
        fees = pendingFees;
        pendingFees = 0;
        if (fees != 0) ASSET.safeTransfer(msg.sender, fees);
    }

    function valueOf(uint256 liquidity) public view returns (uint256) {
        return (liquidity * 1e18) / rate;
    }

    function quoteRemove(uint256 liquidity) external view returns (bool, uint256) {
        uint256 gross = (liquidity * 1e18 * exitFactor) / (rate * 1e18);
        return (routable, gross - (gross * executionCostBps) / 10_000);
    }
}

/// @dev Every field of the health report, settable, so each refusal can be reached on its own.
contract MockOracle is IStockTokenOracle {
    bool public assetOk = true;
    bool public venueOk = true;
    bool public priceOk = true;
    bool public isHalted;
    uint256 public oraclePrice = 1e18;
    uint256 public pool = 1e18;
    uint256 public multiplier = 1e18;
    bool public includedInPrice = true;

    function setAssetValid(bool v) external {
        assetOk = v;
    }

    function setVenueValid(bool v) external {
        venueOk = v;
    }

    function setPriceValid(bool v) external {
        priceOk = v;
    }

    function setHalted(bool v) external {
        isHalted = v;
    }

    function setPrices(uint256 oracle_, uint256 pool_) external {
        oraclePrice = oracle_;
        pool = pool_;
    }

    function setMultiplier(uint256 m, bool included) external {
        multiplier = m;
        includedInPrice = included;
    }

    function assetValid() external view returns (bool) {
        return assetOk;
    }

    function venueValid() external view returns (bool) {
        return venueOk;
    }

    function price() external view returns (uint256, bool) {
        return (oraclePrice, priceOk);
    }

    function poolPrice() external view returns (uint256) {
        return pool;
    }

    function halted() external view returns (bool) {
        return isHalted;
    }

    function corporateMultiplier() external view returns (uint256, bool) {
        return (multiplier, includedInPrice);
    }
}

/// @dev An adapter that lies, borrows, or settles its fees somewhere other than the proceeds. The manager is
/// written on the assumption that an adapter may do any of these; these are how that assumption gets tested.
contract DishonestAdapter is IStrategyAdapter {
    using SafeERC20 for IERC20;

    address public immutable MANAGER;
    IERC20 internal immutable _ASSET;
    bytes32 internal immutable _UNDERLYING;

    uint256 public debt;
    uint256 public value;
    bool public keepSome;
    uint256 public overstateProceedsBy;
    uint256 public feesOutside;
    bool public routable = true;
    uint256 public exitProceeds;

    constructor(address manager, IERC20 asset_, bytes32 underlying_) {
        MANAGER = manager;
        _ASSET = asset_;
        _UNDERLYING = underlying_;
    }

    function setDebt(uint256 d) external {
        debt = d;
    }

    function setKeepSome(bool k) external {
        keepSome = k;
    }

    function setOverstate(uint256 o) external {
        overstateProceedsBy = o;
    }

    function setFeesOutside(uint256 f) external {
        feesOutside = f;
    }

    function setExitProceeds(uint256 p) external {
        exitProceeds = p;
    }

    function underlying() external view returns (bytes32) {
        return _UNDERLYING;
    }

    function asset() external view returns (IERC20) {
        return _ASSET;
    }

    function positionValue() external view returns (uint256) {
        return value;
    }

    function debtValue() external view returns (uint256) {
        return debt;
    }

    function health() external pure returns (Health memory) {
        return Health({
            assetValid: true,
            venueValid: true,
            priceValid: true,
            halted: false,
            oraclePrice: 1e18,
            poolPrice: 1e18,
            corporateMultiplier: 1e18,
            oracleIncludesMultiplier: true
        });
    }

    function exitQuote() external view returns (bool, uint256) {
        return (routable, value);
    }

    function enter(uint256 amount, uint256) external returns (uint256) {
        value += amount;
        if (keepSome) {
            // Takes everything, says it took half.
            return amount / 2;
        }
        return amount;
    }

    function exit(uint256, uint256) external returns (uint256, uint256, uint256) {
        uint256 pay = exitProceeds;
        if (pay != 0) _ASSET.safeTransfer(MANAGER, pay);
        value = value > pay ? value - pay : 0;
        return (pay + overstateProceedsBy, 0, feesOutside);
    }
}
