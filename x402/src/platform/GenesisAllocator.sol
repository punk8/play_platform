// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title GenesisAllocator: hands the genesis supply to the frozen allocation table, once.
/// @notice The table (recipient, amount) is fixed at construction, must sum to the genesis supply and must
/// match the published table hash. `distribute` can be called by anyone, exactly once, after the allocator
/// holds the full amount. It never mints and never keeps a remainder.
/// @dev The constructor must not call the token: when the token creates its allocator from its own
/// constructor the token has no code yet.
contract GenesisAllocator is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Line {
        address to;
        uint256 amount;
    }

    error ZeroAddress();
    error EmptyTable();
    error InvalidLine(uint256 index);
    error AllocationSumMismatch(uint256 sum, uint256 genesisSupply);
    error TableHashMismatch();
    error AlreadyDistributed();
    error GenesisNotFunded();

    event GenesisAllocated(uint256 indexed index, address indexed to, uint256 amount);
    event GenesisDistributed(bytes32 indexed tableHash, uint256 total);

    IERC20 public immutable TOKEN;
    bytes32 public immutable TABLE_HASH;
    uint256 public immutable TOTAL;
    bool public distributed;
    Line[] internal _lines;

    constructor(IERC20 token, Line[] memory lines, bytes32 tableHash, uint256 genesisSupply) {
        if (address(token) == address(0)) revert ZeroAddress();
        if (lines.length == 0) revert EmptyTable();
        if (keccak256(abi.encode(lines)) != tableHash) revert TableHashMismatch();
        uint256 sum;
        for (uint256 i = 0; i < lines.length; i++) {
            if (lines[i].to == address(0) || lines[i].amount == 0) revert InvalidLine(i);
            sum += lines[i].amount;
            _lines.push(lines[i]);
        }
        if (sum != genesisSupply) revert AllocationSumMismatch(sum, genesisSupply);
        TOKEN = token;
        TABLE_HASH = tableHash;
        TOTAL = genesisSupply;
    }

    /// @notice Sends every line its amount. Anyone may call, once, after the allocator has been funded.
    function distribute() external nonReentrant {
        if (distributed) revert AlreadyDistributed();
        if (TOKEN.balanceOf(address(this)) < TOTAL) revert GenesisNotFunded();
        distributed = true;
        uint256 n = _lines.length;
        for (uint256 i = 0; i < n; i++) {
            Line memory line = _lines[i];
            TOKEN.safeTransfer(line.to, line.amount);
            emit GenesisAllocated(i, line.to, line.amount);
        }
        emit GenesisDistributed(TABLE_HASH, TOTAL);
    }

    function lineCount() external view returns (uint256) {
        return _lines.length;
    }

    function lineAt(uint256 index) external view returns (Line memory) {
        return _lines[index];
    }

    function lines() external view returns (Line[] memory) {
        return _lines;
    }
}
