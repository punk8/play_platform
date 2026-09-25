// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IBuybackVenue} from "../interfaces/IBuybackVenue.sol";
import {ISwapRouter02Like} from "../interfaces/IUniswapV3.sol";
import {PotPriceOracle} from "../oracles/PotPriceOracle.sol";
import {POLManager} from "../POLManager.sol";

/// @title UniswapV3BuybackVenue: `$POT` bought on the venue's own router, observed from the protocol's own pool.
/// @notice The market `BuybackExecutor` trades on (P3-BUYBACK-CONTRACT section 4). It spends the settlement asset
/// along a fixed router path that ends `WETH -> $POT` in the pool `PotPriceOracle` reads, and reports what the
/// executor checks before every trade:
///
/// | Field | From |
/// | --- | --- |
/// | `referencePrice` | the oracle's time-weighted mean over `TWAP_WINDOW`, in settlement atoms per whole `$POT` |
/// | `updatedAt` | the Chainlink answer the mean was converted with; the pool part is as of this block |
/// | `depth` | `PotPriceOracle.depthInUnit`: what it takes to lift the `$POT` price by `DEPTH_BAND_BPS`, in settlement atoms |
/// | `periodVolume` | the period's traded volume as a reporter published it, with its evidence (below) |
/// | `protocolOwned` | whether the `$POT` pool is the one the protocol's position is in |
///
/// It refuses to report at all while the pool's spot price is more than `MAX_SPOT_DEVIATION_BPS` from the mean: a
/// market being moved in this block is not one to buy into, and the refusal stops the executor before any money
/// moves.
/// @dev **Volume is published, not read.** A V3 pool keeps no volume, and no on-chain figure measures it without
/// trusting something. So the period's volume is published by a reporter role, per period, with an evidence hash
/// (the swap events it was summed from), and it can only rise within a period. A period nobody reported on has
/// volume zero, and the executor's participation cap then refuses every trade in it — the safe direction.
/// @dev **The internal fee is measured, not estimated.** When the `$POT` pool is the protocol's own, this venue
/// collects the position's fees to the liquidity vault just before the swap and again just after it; the second
/// collection is exactly what this trade paid the protocol's own position. It is reported, converted to the
/// settlement asset, so the executor records it to be removed from revenue. The fees themselves go where they
/// always go: `POLManager.collectFees` names the vault as recipient, and this contract never holds them.
contract UniswapV3BuybackVenue is IBuybackVenue, AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant REPORTER_ROLE = keccak256("REPORTER_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 internal constant ONE = 1e18;

    struct Config {
        /// @notice The executor, and the only caller `buy` accepts.
        address executor;
        ISwapRouter02Like router;
        IERC20 cash;
        IERC20 pot;
        PotPriceOracle oracle;
        /// @notice `cash -> ... -> WETH -> $POT` as the router encodes a path; the last hop is the oracle's pool.
        bytes path;
        uint32 twapWindow;
        uint16 maxSpotDeviationBps;
        uint16 depthBandBps;
        /// @notice The protocol's own position in the `$POT` pool, or zero if it has none there.
        POLManager polManager;
    }

    struct VolumeReport {
        uint256 volume;
        uint64 asOf;
        bytes32 evidenceHash;
    }

    error ZeroAddress();
    error InvalidConfig();
    error InvalidPath();
    error NotExecutor(address caller);
    error SpotDeviates(uint256 spotWethPerPot, uint256 meanWethPerPot, uint16 capBps);
    error VolumeWentDown(uint64 periodId, uint256 reported, uint256 previous);
    error InvalidReport();

    event VolumeReported(uint64 indexed periodId, uint256 volume, uint64 asOf, bytes32 evidenceHash);
    event Filled(uint256 spent, uint256 potOut, uint256 internalFeeRebate, bool protocolOwned);

    address public immutable EXECUTOR;
    ISwapRouter02Like public immutable ROUTER;
    IERC20 public immutable CASH;
    IERC20 public immutable POT;
    address public immutable WETH;
    PotPriceOracle public immutable ORACLE;
    uint32 public immutable TWAP_WINDOW;
    uint16 public immutable MAX_SPOT_DEVIATION_BPS;
    uint16 public immutable DEPTH_BAND_BPS;
    POLManager public immutable POL;

    bytes internal _path;
    mapping(uint64 periodId => VolumeReport) internal _volumes;

    constructor(address admin, Config memory c) {
        if (
            admin == address(0) || c.executor == address(0) || address(c.router) == address(0)
                || address(c.cash) == address(0) || address(c.pot) == address(0) || address(c.oracle) == address(0)
        ) revert ZeroAddress();
        if (c.twapWindow == 0 || c.maxSpotDeviationBps == 0 || c.maxSpotDeviationBps > BPS) revert InvalidConfig();
        if (c.depthBandBps == 0 || c.depthBandBps > BPS) revert InvalidConfig();
        if (address(c.pot) != c.oracle.POT()) revert InvalidConfig();
        // The reference price is in the oracle's unit; the cash spent must be counted in the same one.
        if (IERC20Metadata(address(c.cash)).decimals() != c.oracle.UNIT_DECIMALS()) revert InvalidConfig();
        _checkPath(c.path, address(c.cash), c.oracle.WETH(), c.oracle.FEE(), address(c.pot));
        EXECUTOR = c.executor;
        ROUTER = c.router;
        CASH = c.cash;
        POT = c.pot;
        WETH = c.oracle.WETH();
        ORACLE = c.oracle;
        TWAP_WINDOW = c.twapWindow;
        MAX_SPOT_DEVIATION_BPS = c.maxSpotDeviationBps;
        DEPTH_BAND_BPS = c.depthBandBps;
        POL = c.polManager;
        _path = c.path;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ============ volume ============

    /// @notice Publishes a period's traded volume so far, in settlement atoms, with the evidence it was summed from.
    /// Within a period it can only rise: volume already traded cannot be untraded, and a figure that could fall
    /// could be lowered after a trade it allowed.
    function reportVolume(uint64 periodId, uint256 volume, uint64 asOf, bytes32 evidenceHash)
        external
        onlyRole(REPORTER_ROLE)
    {
        if (evidenceHash == bytes32(0) || asOf > block.timestamp) revert InvalidReport();
        VolumeReport storage r = _volumes[periodId];
        if (volume < r.volume) revert VolumeWentDown(periodId, volume, r.volume);
        if (asOf < r.asOf) revert InvalidReport();
        r.volume = volume;
        r.asOf = asOf;
        r.evidenceHash = evidenceHash;
        emit VolumeReported(periodId, volume, asOf, evidenceHash);
    }

    function volumeOf(uint64 periodId) external view returns (VolumeReport memory) {
        return _volumes[periodId];
    }

    function path() external view returns (bytes memory) {
        return _path;
    }

    // ============ the venue ============

    function observe(uint64 periodId) external view returns (Observation memory o) {
        PotPriceOracle.Reading memory r = ORACLE.price(TWAP_WINDOW);
        (uint256 spot,) = ORACLE.spotWethPerPot();
        uint256 gap = spot > r.wethPerPot ? spot - r.wethPerPot : r.wethPerPot - spot;
        if (gap * BPS > r.wethPerPot * MAX_SPOT_DEVIATION_BPS) {
            revert SpotDeviates(spot, r.wethPerPot, MAX_SPOT_DEVIATION_BPS);
        }
        o.referencePrice = r.unitPerPot;
        o.updatedAt = r.updatedAt;
        o.depth = ORACLE.depthInUnit(r, DEPTH_BAND_BPS);
        o.periodVolume = _volumes[periodId].volume;
        o.protocolOwned = _protocolOwned();
    }

    function buy(uint256 maxSpend, uint256 minPotOut)
        external
        nonReentrant
        returns (uint256 potOut, uint256 spent, uint256 internalFeeRebate)
    {
        if (msg.sender != EXECUTOR) revert NotExecutor(msg.sender);
        CASH.safeTransferFrom(msg.sender, address(this), maxSpend);
        bool own = _protocolOwned();
        // Everything the position had earned before this trade goes to the vault first, so what the next
        // collection finds is this trade's fee and nothing else.
        if (own) POL.collectFees();

        CASH.forceApprove(address(ROUTER), maxSpend);
        potOut = ROUTER.exactInput(
            ISwapRouter02Like.ExactInputParams({
                path: _path, recipient: msg.sender, amountIn: maxSpend, amountOutMinimum: minPotOut
            })
        );
        CASH.forceApprove(address(ROUTER), 0);
        spent = maxSpend;

        if (own) {
            (uint256 fee0, uint256 fee1) = POL.collectFees();
            uint256 wethFee = WETH < address(POT) ? fee0 : fee1;
            (uint256 unitPerWeth,) = ORACLE.unitPerWeth();
            internalFeeRebate = Math.mulDiv(wethFee, unitPerWeth, ONE);
        }
        // Keeps the long-window record current; a checkpoint is never a reason for a trade to fail.
        try ORACLE.poke() {} catch {}
        emit Filled(spent, potOut, internalFeeRebate, own);
    }

    // ============ internals ============

    function _protocolOwned() internal view returns (bool) {
        if (address(POL) == address(0) || POL.positionId() == 0) return false;
        return POL.pool() == ORACLE.pool();
    }

    /// @dev `cash (fee token)* fee WETH fee POT`: starts at the cash, ends at `$POT`, and the last hop is the
    /// oracle's pool, so the price the executor checks against is the price of the pool the trade ends in.
    function _checkPath(bytes memory p, address cash, address weth, uint24 fee, address pot) internal pure {
        uint256 n = p.length;
        if (n < 43 || (n - 20) % 23 != 0) revert InvalidPath();
        if (_addressAt(p, 0) != cash || _addressAt(p, n - 20) != pot) revert InvalidPath();
        if (_addressAt(p, n - 43) != weth || _feeAt(p, n - 23) != fee) revert InvalidPath();
    }

    function _addressAt(bytes memory p, uint256 offset) internal pure returns (address a) {
        assembly ("memory-safe") {
            a := shr(96, mload(add(add(p, 32), offset)))
        }
    }

    function _feeAt(bytes memory p, uint256 offset) internal pure returns (uint24 f) {
        assembly ("memory-safe") {
            f := shr(232, mload(add(add(p, 32), offset)))
        }
    }
}
