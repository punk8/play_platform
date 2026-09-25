// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title GrantEscrow: the growth budget, and the grants a decided round carved out of it.
/// @notice Holds the budget before a round opens and each project's award after one is decided. The governor is
/// the only caller: it allocates when a round is decided, releases one milestone at a time, and cancels a
/// project's unreleased milestones back into the unallocated pool.
/// @dev No sweep and no rescue. What the escrow holds above what it has allocated is the **unallocated** pool,
/// and the only way out of it is a round's allocation or the governor returning it on the Timelock's
/// instruction — never an arbitrary transfer (P3-GROWTH-BUDGET-CONTRACT section 4).
contract GrantEscrow {
    using SafeERC20 for IERC20;

    error NotGovernor();
    error ZeroAddress();
    error NotUnallocated(uint256 requested, uint256 available);
    error NotAllocated(uint256 requested, uint256 available);

    event Allocated(uint256 indexed roundId, uint256 indexed projectId, address indexed asset, uint256 amount);
    event Released(uint256 indexed roundId, uint256 indexed projectId, address indexed to, uint256 amount);
    event Cancelled(uint256 indexed roundId, uint256 indexed projectId, address indexed asset, uint256 amount);
    event Returned(address indexed asset, address indexed to, uint256 amount);

    /// @notice The only address that may instruct this escrow; set at construction and immutable.
    address public immutable GOVERNOR;

    /// @notice What is spoken for, per asset: allocated to a project and neither released nor cancelled.
    mapping(address asset => uint256) public allocated;

    constructor(address governor) {
        if (governor == address(0)) revert ZeroAddress();
        GOVERNOR = governor;
    }

    modifier onlyGovernor() {
        if (msg.sender != GOVERNOR) revert NotGovernor();
        _;
    }

    /// @notice What this escrow holds and has not promised to anybody.
    function unallocated(IERC20 asset) public view returns (uint256) {
        uint256 held = asset.balanceOf(address(this));
        uint256 spoken = allocated[address(asset)];
        return held > spoken ? held - spoken : 0;
    }

    /// @notice Sets a project's award aside. Refused unless the escrow is actually holding it, unspoken for.
    function allocate(uint256 roundId, uint256 projectId, IERC20 asset, uint256 amount) external onlyGovernor {
        uint256 free = unallocated(asset);
        if (amount > free) revert NotUnallocated(amount, free);
        allocated[address(asset)] += amount;
        emit Allocated(roundId, projectId, address(asset), amount);
    }

    /// @notice Pays one milestone to the recipient the round named.
    function release(uint256 roundId, uint256 projectId, IERC20 asset, address to, uint256 amount)
        external
        onlyGovernor
    {
        uint256 spoken = allocated[address(asset)];
        if (amount > spoken) revert NotAllocated(amount, spoken);
        allocated[address(asset)] = spoken - amount;
        asset.safeTransfer(to, amount);
        emit Released(roundId, projectId, to, amount);
    }

    /// @notice Returns a project's unreleased award to the unallocated pool. Nothing leaves the escrow.
    function cancel(uint256 roundId, uint256 projectId, IERC20 asset, uint256 amount) external onlyGovernor {
        uint256 spoken = allocated[address(asset)];
        if (amount > spoken) revert NotAllocated(amount, spoken);
        allocated[address(asset)] = spoken - amount;
        emit Cancelled(roundId, projectId, address(asset), amount);
    }

    /// @notice Sends unallocated budget back where it came from. Only what no round has promised.
    function returnUnallocated(IERC20 asset, address to, uint256 amount) external onlyGovernor {
        uint256 free = unallocated(asset);
        if (amount > free) revert NotUnallocated(amount, free);
        asset.safeTransfer(to, amount);
        emit Returned(address(asset), to, amount);
    }
}
