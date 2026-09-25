// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {BondDepository} from "../BondDepository.sol";
import {PotPriceOracle} from "./PotPriceOracle.sol";
import {L2Block} from "../lib/L2Block.sol";

/// @title OracleBondQuoter: bond quotes nobody types in.
/// @notice `BondDepository` prices every purchase from a quote a role publishes (P3-BOND-CONTRACT section 3). This
/// contract is that role, and it publishes only what `PotPriceOracle` reads: the `$POT` reference as the pool's
/// time-weighted mean over at least `WINDOW` (never under the thirty days V0.4 page 29 requires), the bond asset's
/// price, the window actually observed, and an evidence hash that binds the reading it came from. Anyone may call
/// `refresh`; nobody can choose what it writes.
/// @dev Three refusals, each before anything is written:
/// - **A thin market.** Below `MIN_DEPTH` of depth within `DEPTH_BAND_BPS` there is no quote. V0.4 page 29 makes
///   real market depth a precondition of selling bonds at all, not something a completed sale implies.
/// - **An asset it cannot price from the same reading.** The settlement asset (one whole unit is `10^decimals`
///   atoms) and WETH (Chainlink's ETH/USD, the same answer the `$POT` price was converted with) and nothing else.
/// - **A window the oracle cannot cover.** `ObservationTooShort`, from the oracle, with what is available.
/// A quote expires after `VALIDITY`, and never later than the moment the feed answer inside it would be too old
/// for the oracle to use.
contract OracleBondQuoter {
    /// @notice V0.4 page 29's floor on the price observation window.
    uint32 public constant MIN_WINDOW = 30 days;

    struct Config {
        BondDepository bonds;
        PotPriceOracle oracle;
        /// @notice The settlement asset, the unit every quote is in.
        address unit;
        uint32 window;
        uint32 validity;
        uint256 minDepth;
        uint16 depthBandBps;
    }

    error ZeroAddress();
    error InvalidConfig();
    error UnknownProgram(uint64 programId);
    error UnsupportedAsset(address asset);
    error TooThin(uint256 depth, uint256 minDepth);

    event Quoted(
        uint64 indexed programId, uint256 referencePrice, uint256 assetPrice, uint64 observed, bytes32 evidenceHash
    );

    BondDepository public immutable BONDS;
    PotPriceOracle public immutable ORACLE;
    address public immutable UNIT;
    uint8 public immutable UNIT_DECIMALS;
    uint32 public immutable WINDOW;
    uint32 public immutable VALIDITY;
    uint256 public immutable MIN_DEPTH;
    uint16 public immutable DEPTH_BAND_BPS;

    constructor(Config memory c) {
        if (address(c.bonds) == address(0) || address(c.oracle) == address(0) || c.unit == address(0)) {
            revert ZeroAddress();
        }
        if (c.window < MIN_WINDOW || c.validity == 0 || c.minDepth == 0) revert InvalidConfig();
        if (c.depthBandBps == 0 || c.depthBandBps > 10_000) revert InvalidConfig();
        if (address(c.bonds.POT()) != c.oracle.POT()) revert InvalidConfig();
        uint8 decimals = IERC20Metadata(c.unit).decimals();
        if (decimals != c.oracle.UNIT_DECIMALS()) revert InvalidConfig();
        BONDS = c.bonds;
        ORACLE = c.oracle;
        UNIT = c.unit;
        UNIT_DECIMALS = decimals;
        WINDOW = c.window;
        VALIDITY = c.validity;
        MIN_DEPTH = c.minDepth;
        DEPTH_BAND_BPS = c.depthBandBps;
    }

    /// @notice The quote `refresh` would publish for `programId` now, and the reading it comes from.
    function quoteFor(uint64 programId)
        public
        view
        returns (BondDepository.Quote memory q, PotPriceOracle.Reading memory r)
    {
        BondDepository.Program memory p = BONDS.programOf(programId);
        if (!p.exists) revert UnknownProgram(programId);
        r = ORACLE.price(WINDOW);
        uint256 depth = ORACLE.depthInUnit(r, DEPTH_BAND_BPS);
        if (depth < MIN_DEPTH) revert TooThin(depth, MIN_DEPTH);
        uint256 assetPrice;
        if (address(p.asset) == UNIT) assetPrice = 10 ** UNIT_DECIMALS;
        else if (address(p.asset) == ORACLE.WETH()) assetPrice = r.unitPerWeth;
        else revert UnsupportedAsset(address(p.asset));
        uint64 expiresAt = uint64(block.timestamp) + VALIDITY;
        uint64 feedLimit = r.updatedAt + uint64(ORACLE.MAX_FEED_AGE());
        if (feedLimit < expiresAt) expiresAt = feedLimit;
        q = BondDepository.Quote({
            referencePrice: r.unitPerPot,
            assetPrice: assetPrice,
            observationWindow: r.observed,
            expiresAt: expiresAt,
            evidenceHash: keccak256(abi.encode(block.chainid, address(ORACLE), L2Block.number(), programId, r))
        });
    }

    /// @notice Publishes a fresh quote for `programId` from the oracle. Permissionless: the caller pays the gas and
    /// chooses nothing.
    function refresh(uint64 programId) external returns (BondDepository.Quote memory q) {
        // Keeps the long-window record current; a checkpoint is never a reason for a quote to fail.
        try ORACLE.poke() {} catch {}
        (q,) = quoteFor(programId);
        BONDS.setQuote(programId, q);
        emit Quoted(programId, q.referencePrice, q.assetPrice, q.observationWindow, q.evidenceHash);
    }
}
