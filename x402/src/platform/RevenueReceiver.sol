// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IProtocolRegistry} from "./interfaces/IProtocolRegistry.sol";
import {IRevenueReceiver} from "./interfaces/IRevenueReceiver.sol";

/// @title RevenueReceiver: one receiving address per registered dApp.
/// @notice Attribution of revenue is by address: whatever a dApp pays to its receiver is that dApp's
/// contribution once the collector sweeps it. Deployed only as minimal clones with immutable arguments
/// `(registry, protocolId)`; the clone has no storage and no initializer, so there is nothing to race.
/// Only the registry's collector can move balances out, and only through `forward`.
contract RevenueReceiver is IRevenueReceiver {
    using SafeERC20 for IERC20;

    error NotCollector();

    event Forwarded(IERC20 indexed asset, address indexed to, uint256 amount);

    function registry() public view returns (address r) {
        (r,) = _args();
    }

    function protocolId() public view returns (uint256 id) {
        (, id) = _args();
    }

    function forward(IERC20 asset, address to, uint256 amount) external {
        (address reg,) = _args();
        if (msg.sender != IProtocolRegistry(reg).collector()) revert NotCollector();
        asset.safeTransfer(to, amount);
        emit Forwarded(asset, to, amount);
    }

    function _args() internal view returns (address, uint256) {
        return abi.decode(Clones.fetchCloneArgs(address(this)), (address, uint256));
    }
}
