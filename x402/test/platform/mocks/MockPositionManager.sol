// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPositionManager} from "../../../src/platform/interfaces/IPositionManager.sol";
import {MockV3Factory, MockV3Pool} from "./MockV3.sol";

/// @dev A venue that behaves like a Uniswap V3 position manager for the parts the platform uses: it pulls the
/// tokens it was approved for, mints a position NFT to the named recipient, keeps what each position owes, and
/// pays it only to the recipient a collect names. Liquidity is the plain sum of the two amounts; the pricing is
/// not the point — custody, recipients and approvals are. Test-only; never deployed.
contract MockPositionManager is ERC721 {
    // Not `is IPositionManager`: ERC721's three-argument `safeTransferFrom` is not virtual in this version, so the
    // mock matches the interface by signature instead of by inheritance. A caller through the interface cannot tell.
    using SafeERC20 for IERC20;

    struct Position {
        address token0;
        address token1;
        uint128 liquidity;
        uint256 owed0;
        uint256 owed1;
    }

    error Expired();
    error TooLittle();
    error NotOwnerOrApproved();
    error UnknownPosition();

    uint256 public nextId = 1;
    mapping(uint256 tokenId => Position) public positionOf;
    /// @dev Set by a test to pretend the pool took less than asked, so the minimums are exercised.
    uint256 public useBps = 10_000;
    /// @dev The factory whose pools this manager mints into, as the venue's position manager has one.
    MockV3Factory public immutable factory;

    constructor() ERC721("Mock Position", "MPOS") {
        factory = new MockV3Factory();
    }

    /// @dev As the venue: creates and prices the pool if it does not exist, and otherwise returns it untouched at
    /// whatever price it already has. The tick is not derived from the price here; a test that cares sets both.
    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        payable
        returns (address pool)
    {
        pool = factory.getPool(token0, token1, fee);
        if (pool == address(0)) {
            pool = factory.createPool(token0, token1, fee);
            MockV3Pool(pool).initialize(sqrtPriceX96, 0);
        } else if (!MockV3Pool(pool).initialized()) {
            MockV3Pool(pool).initialize(sqrtPriceX96, 0);
        }
    }

    function setUseBps(uint256 bps) external {
        useBps = bps;
    }

    /// @dev Adds fees the position owes, as a swap through the range would.
    function accrueFees(uint256 tokenId, uint256 amount0, uint256 amount1) external {
        positionOf[tokenId].owed0 += amount0;
        positionOf[tokenId].owed1 += amount1;
    }

    function mint(IPositionManager.MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        if (block.timestamp > params.deadline) revert Expired();
        amount0 = params.amount0Desired * useBps / 10_000;
        amount1 = params.amount1Desired * useBps / 10_000;
        if (amount0 < params.amount0Min || amount1 < params.amount1Min) revert TooLittle();
        if (amount0 > 0) IERC20(params.token0).safeTransferFrom(msg.sender, address(this), amount0);
        if (amount1 > 0) IERC20(params.token1).safeTransferFrom(msg.sender, address(this), amount1);
        tokenId = nextId++;
        liquidity = uint128(amount0 + amount1);
        positionOf[tokenId] =
            Position({token0: params.token0, token1: params.token1, liquidity: liquidity, owed0: 0, owed1: 0});
        _safeMint(params.recipient, tokenId);
    }

    function increaseLiquidity(IPositionManager.IncreaseLiquidityParams calldata params)
        external
        payable
        returns (uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        if (block.timestamp > params.deadline) revert Expired();
        Position storage p = _load(params.tokenId);
        amount0 = params.amount0Desired * useBps / 10_000;
        amount1 = params.amount1Desired * useBps / 10_000;
        if (amount0 < params.amount0Min || amount1 < params.amount1Min) revert TooLittle();
        if (amount0 > 0) IERC20(p.token0).safeTransferFrom(msg.sender, address(this), amount0);
        if (amount1 > 0) IERC20(p.token1).safeTransferFrom(msg.sender, address(this), amount1);
        liquidity = uint128(amount0 + amount1);
        p.liquidity += liquidity;
    }

    function decreaseLiquidity(IPositionManager.DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1)
    {
        if (block.timestamp > params.deadline) revert Expired();
        Position storage p = _load(params.tokenId);
        if (!_isAuthorized(_ownerOf(params.tokenId), msg.sender, params.tokenId)) revert NotOwnerOrApproved();
        // Half of the liquidity is each side, so the split is easy to check in a test.
        amount0 = uint256(params.liquidity) / 2;
        amount1 = uint256(params.liquidity) - amount0;
        if (amount0 < params.amount0Min || amount1 < params.amount1Min) revert TooLittle();
        p.liquidity -= params.liquidity;
        p.owed0 += amount0;
        p.owed1 += amount1;
    }

    function collect(IPositionManager.CollectParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1)
    {
        Position storage p = _load(params.tokenId);
        if (!_isAuthorized(_ownerOf(params.tokenId), msg.sender, params.tokenId)) revert NotOwnerOrApproved();
        amount0 = p.owed0 < params.amount0Max ? p.owed0 : params.amount0Max;
        amount1 = p.owed1 < params.amount1Max ? p.owed1 : params.amount1Max;
        p.owed0 -= amount0;
        p.owed1 -= amount1;
        if (amount0 > 0) IERC20(p.token0).safeTransfer(params.recipient, amount0);
        if (amount1 > 0) IERC20(p.token1).safeTransfer(params.recipient, amount1);
    }

    function _load(uint256 tokenId) internal view returns (Position storage p) {
        p = positionOf[tokenId];
        if (p.token0 == address(0)) revert UnknownPosition();
    }
}
