// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MockPositionManager} from "./MockPositionManager.sol";

/// @dev SwapRouter02's exact-input call for a unit test: it takes the path's first token, pays the last one at a
/// price the test sets, and — when told which position the trade runs through — credits that position a fee in
/// WETH, as a real swap through the protocol's own range would. The fork test runs the venue's real router.
contract MockSwapRouter {
    using SafeERC20 for IERC20;

    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    /// @dev Input-token atoms per whole output token.
    uint256 public fillPrice = 1;
    /// @dev The same, for one direction of one pair, where a test needs the two ways round to differ.
    mapping(address tokenIn => mapping(address tokenOut => uint256)) public pairPrice;
    MockPositionManager public feeVenue;
    uint256 public feeTokenId;
    uint256 public fee0;
    uint256 public fee1;

    function setFillPrice(uint256 price) external {
        fillPrice = price;
    }

    function setPairPrice(address tokenIn, address tokenOut, uint256 price) external {
        pairPrice[tokenIn][tokenOut] = price;
    }

    function setFee(MockPositionManager venue, uint256 tokenId, uint256 amount0, uint256 amount1) external {
        (feeVenue, feeTokenId, fee0, fee1) = (venue, tokenId, amount0, amount1);
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256 out) {
        address tokenIn = address(bytes20(p.path[0:20]));
        address tokenOut = address(bytes20(p.path[p.path.length - 20:]));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), p.amountIn);
        uint256 price = pairPrice[tokenIn][tokenOut];
        out = (p.amountIn * 1e18) / (price == 0 ? fillPrice : price);
        require(out >= p.amountOutMinimum, "Too little received");
        IERC20(tokenOut).safeTransfer(p.recipient, out);
        if (address(feeVenue) != address(0)) feeVenue.accrueFees(feeTokenId, fee0, fee1);
    }
}
