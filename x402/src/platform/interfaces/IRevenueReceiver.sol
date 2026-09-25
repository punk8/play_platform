// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice A per-dApp receiving address; only the collector may move what lands here.
interface IRevenueReceiver {
    function forward(IERC20 asset, address to, uint256 amount) external;
}
