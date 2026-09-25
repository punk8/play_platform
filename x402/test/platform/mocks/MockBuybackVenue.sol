// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IBuybackVenue} from "../../../src/platform/interfaces/IBuybackVenue.sol";

/// @dev A stand-in for a `$POT` market. None exists on Robinhood testnet, so every condition the executor
/// has to refuse — a stale observation, a thin book, a bad fill, a venue that lies about what it did — is
/// something this contract can be told to do.
contract MockBuybackVenue is IBuybackVenue {
    using SafeERC20 for IERC20;

    IERC20 public immutable CASH;
    IERC20 public immutable POT;

    uint256 public referencePrice = 1e18;
    /// @notice What a buy actually fills at. Different from the reference is exactly the point.
    uint256 public fillPrice = 1e18;
    uint256 public depth = 1_000_000e18;
    uint256 public periodVolume = 1_000_000e18;
    uint64 public updatedAt;
    bool public protocolOwned;
    uint256 public rebate;
    uint256 public overstatePotBy;
    uint256 public understateSpendBy;

    constructor(IERC20 cash, IERC20 pot) {
        CASH = cash;
        POT = pot;
        updatedAt = uint64(block.timestamp);
    }

    function setReferencePrice(uint256 v) external {
        referencePrice = v;
    }

    function setFillPrice(uint256 v) external {
        fillPrice = v;
    }

    function setDepth(uint256 v) external {
        depth = v;
    }

    function setPeriodVolume(uint256 v) external {
        periodVolume = v;
    }

    function setUpdatedAt(uint64 v) external {
        updatedAt = v;
    }

    function setProtocolOwned(bool v) external {
        protocolOwned = v;
    }

    function setRebate(uint256 v) external {
        rebate = v;
    }

    function setOverstatePot(uint256 v) external {
        overstatePotBy = v;
    }

    function setUnderstateSpend(uint256 v) external {
        understateSpendBy = v;
    }

    function observe(uint64) external view returns (Observation memory) {
        return Observation({
            referencePrice: referencePrice,
            depth: depth,
            periodVolume: periodVolume,
            updatedAt: updatedAt,
            protocolOwned: protocolOwned
        });
    }

    function buy(uint256 maxSpend, uint256 minPotOut) external returns (uint256, uint256, uint256) {
        uint256 out = (maxSpend * 1e18) / fillPrice;
        require(out >= minPotOut, "min pot out");
        CASH.safeTransferFrom(msg.sender, address(this), maxSpend);
        POT.safeTransfer(msg.sender, out);
        return (out + overstatePotBy, maxSpend - understateSpendBy, rebate);
    }
}
