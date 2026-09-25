// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title GenesisLineEscrow: holds one genesis allocation line until its final vault exists, then forwards it once.
/// @notice The stage-2 vaults (SalePOTReserve, MarketLiquidityVault) do not exist at TGE, but the genesis table
/// must name every line's address when the token is created. Those lines go to an escrow each: the admin
/// (Timelock) forwards the escrow's whole balance of a token exactly once, to the final vault. There is no
/// other function, no partial move and no second chance, so the line can never be split or redirected later.
contract GenesisLineEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error InvalidLine();
    error NotAdmin();
    error AlreadyForwarded(address token);
    error NothingToForward(address token);

    event Forwarded(bytes32 indexed line, address indexed token, address indexed to, uint256 amount);

    address public immutable ADMIN;
    bytes32 public immutable LINE;

    /// @dev Where each token was forwarded; a non-zero entry closes that token for good.
    mapping(address token => address to) public forwardedTo;

    constructor(address admin, bytes32 line) {
        if (admin == address(0)) revert ZeroAddress();
        if (line == bytes32(0)) revert InvalidLine();
        ADMIN = admin;
        LINE = line;
    }

    /// @notice Moves the whole balance of `token` to the final vault, once.
    function forward(IERC20 token, address to) external nonReentrant returns (uint256 amount) {
        if (msg.sender != ADMIN) revert NotAdmin();
        if (to == address(0)) revert ZeroAddress();
        if (forwardedTo[address(token)] != address(0)) revert AlreadyForwarded(address(token));
        amount = token.balanceOf(address(this));
        if (amount == 0) revert NothingToForward(address(token));
        forwardedTo[address(token)] = to;
        token.safeTransfer(to, amount);
        emit Forwarded(LINE, address(token), to, amount);
    }
}
