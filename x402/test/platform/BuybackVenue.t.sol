// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockPositionManager} from "./mocks/MockPositionManager.sol";
import {MockSwapRouter} from "./mocks/MockSwapRouter.sol";
import {MockV3Factory, MockV3Pool} from "./mocks/MockV3.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {MarketLiquidityVault} from "../../src/platform/MarketLiquidityVault.sol";
import {POLManager} from "../../src/platform/POLManager.sol";
import {CapitalAllocationPolicy} from "../../src/platform/CapitalAllocationPolicy.sol";
import {BuybackExecutor} from "../../src/platform/BuybackExecutor.sol";
import {MockPurchasedPotLedger} from "./mocks/MockPurchasedPotLedger.sol";
import {IBuybackVenue} from "../../src/platform/interfaces/IBuybackVenue.sol";
import {IPositionManager} from "../../src/platform/interfaces/IPositionManager.sol";
import {IChainlinkFeed} from "../../src/platform/interfaces/IChainlinkFeed.sol";
import {ISwapRouter02Like, IUniswapV3FactoryLike} from "../../src/platform/interfaces/IUniswapV3.sol";
import {PotPriceOracle} from "../../src/platform/oracles/PotPriceOracle.sol";
import {FeedReader} from "../../src/platform/oracles/FeedReader.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";
import {UniswapV3BuybackVenue} from "../../src/platform/venues/UniswapV3BuybackVenue.sol";

/// @dev The real buyback venue's own rules, against mocks of the pool and the router. The fork test
/// (`test/platform/fork/VenueFork.t.sol`) runs the same contract against the venue deployed on chain 4663.
contract BuybackVenueTest is Test {
    uint256 constant GENESIS = 8_000_000e18;
    uint24 constant FEE = 3000;
    uint128 constant L = 5e22;
    uint32 constant WINDOW = 30 minutes;

    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal treasury = address(0x7EA5);
    address internal operator = address(0xE8);
    address internal reporter = address(0x4E9);
    address internal stranger = address(0x5713);
    address internal rewardReserve = address(0xEE5E);
    address internal partnerReserve = address(0xBA57);

    MockERC20 internal cash;
    MockERC20 internal weth;
    POTToken internal pot;
    MockPositionManager internal npm;
    MarketLiquidityVault internal vault;
    POLManager internal pol;
    MockV3Pool internal pool;
    MockChainlinkFeed internal ethUsd;
    PotPriceOracle internal oracle;
    MockSwapRouter internal router;
    CapitalAllocationPolicy internal policy;
    BuybackExecutor internal buyback;
    UniswapV3BuybackVenue internal venue;
    int24 internal potTick;
    uint256 internal tokenId;

    function setUp() public {
        vm.warp(1_800_000_000);
        cash = new MockERC20("Global Dollar", "USDG", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, GENESIS);
        pot = new POTToken("Playpot", "POT", GENESIS, 10_000_000e18, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();
        // About 1e-5 WETH per POT, whichever way round the pair sorts.
        potTick = address(pot) < address(weth) ? int24(-115_140) : int24(115_140);

        npm = new MockPositionManager();
        (address t0, address t1) =
            address(pot) < address(weth) ? (address(pot), address(weth)) : (address(weth), address(pot));
        vault = new MarketLiquidityVault(IPositionManager(address(npm)), IERC20(t0), IERC20(t1));
        pol = new POLManager(timelock, guardian, vault);
        vault.setManager(address(pol));
        vm.prank(treasury);
        pot.transfer(address(vault), 500_000e18);
        weth.mint(address(vault), 5 ether);
        uint160 price = TickPrice.sqrtPriceX96(potTick);
        vm.startPrank(timelock);
        pol.freezePoolTerms(
            POLManager.PoolTerms({
                token0: t0,
                token1: t1,
                fee: FEE,
                tickLower: -887_220,
                tickUpper: 887_220,
                amount0: t0 == address(pot) ? 500_000e18 : 5 ether,
                amount1: t1 == address(pot) ? 500_000e18 : 5 ether,
                amount0Min: 0,
                amount1Min: 0,
                sqrtPriceX96: price,
                sqrtPriceMinX96: price - price / 100,
                sqrtPriceMaxX96: price + price / 100,
                observationCardinalityNext: 0,
                termsHash: keccak256("pool-terms")
            })
        );
        tokenId = pol.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
        pool = MockV3Pool(pol.pool());
        pool.setState(price, potTick, L);
        pool.setBufferSeconds(1 hours);

        ethUsd = new MockChainlinkFeed(8, 2730.68e8);
        oracle = new PotPriceOracle(
            PotPriceOracle.Config({
                factory: IUniswapV3FactoryLike(address(npm.factory())),
                pot: address(pot),
                weth: address(weth),
                fee: FEE,
                ethUsd: IChainlinkFeed(address(ethUsd)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                unitDecimals: 6,
                maxFeedAge: 1 days + 1 hours,
                checkpointSpacing: 1 hours
            })
        );
        router = new MockSwapRouter();
        vm.prank(treasury);
        pot.transfer(address(router), 1_000_000e18);

        policy = new CapitalAllocationPolicy(timelock);
        buyback = new BuybackExecutor(
            timelock,
            IERC20(address(cash)),
            ERC20Burnable(address(pot)),
            policy,
            new MockPurchasedPotLedger(),
            rewardReserve,
            address(vault),
            partnerReserve
        );
        venue = new UniswapV3BuybackVenue(timelock, _config());
        vm.startPrank(timelock);
        policy.grantRole(policy.BUDGET_ROLE(), timelock);
        policy.grantRole(policy.EXECUTOR_ROLE(), address(buyback));
        buyback.grantRole(buyback.EXECUTOR_ROLE(), operator);
        buyback.setVenue(IBuybackVenue(address(venue)), true);
        buyback.setLimits(
            BuybackExecutor.Limits({
                maxBatch: 10_000e6,
                minDepth: 1_000e6,
                maxSlippageBps: 100,
                maxParticipationBps: 1000,
                // Chainlink's ETH/USD heartbeat on chain 4663 is 24 hours; a limit shorter than that refuses a
                // perfectly current feed on a quiet day.
                maxPriceAge: 1 days + 1 hours
            })
        );
        venue.grantRole(venue.REPORTER_ROLE(), reporter);
        policy.setPolicy(1, 100_000e6, 0, 0);
        policy.openPeriod(
            1,
            CapitalAllocationPolicy.PeriodInput({
                surplus: 1_000_000e6, approvedCosts: 0, lossToRecover: 0, cashFloor: 0, evidenceHash: keccak256("p1")
            })
        );
        vm.stopPrank();
        cash.mint(address(buyback), 1_000_000e6);
        vm.warp(block.timestamp + 1 hours);
    }

    function _path(address a, uint24 f1, address b, uint24 f2, address c) internal pure returns (bytes memory) {
        return abi.encodePacked(a, f1, b, f2, c);
    }

    function _config() internal view returns (UniswapV3BuybackVenue.Config memory) {
        return UniswapV3BuybackVenue.Config({
            executor: address(buyback),
            router: ISwapRouter02Like(address(router)),
            cash: IERC20(address(cash)),
            pot: IERC20(address(pot)),
            oracle: oracle,
            path: _path(address(cash), 100, address(weth), FEE, address(pot)),
            twapWindow: WINDOW,
            maxSpotDeviationBps: 200,
            depthBandBps: 200,
            polManager: pol
        });
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploy(UniswapV3BuybackVenue.Config memory c) external returns (UniswapV3BuybackVenue) {
        return new UniswapV3BuybackVenue(timelock, c);
    }

    function _report(uint256 volume) internal {
        vm.prank(reporter);
        venue.reportVolume(1, volume, uint64(block.timestamp), keccak256("swap events of period 1"));
    }

    function test_BV01_ThePathMustEndInThePoolTheOracleReads() public {
        UniswapV3BuybackVenue.Config memory c = _config();
        c.path = _path(address(weth), 100, address(cash), FEE, address(pot)); // does not start with the cash
        vm.expectRevert(UniswapV3BuybackVenue.InvalidPath.selector);
        this.deploy(c);
        c.path = _path(address(cash), 100, address(weth), FEE, address(weth)); // does not end in POT
        vm.expectRevert(UniswapV3BuybackVenue.InvalidPath.selector);
        this.deploy(c);
        c.path = _path(address(weth), 100, address(cash), FEE, address(pot)); // the last hop is not WETH
        vm.expectRevert(UniswapV3BuybackVenue.InvalidPath.selector);
        this.deploy(c);
        c.path = _path(address(cash), 100, address(weth), 500, address(pot)); // not the oracle's fee tier
        vm.expectRevert(UniswapV3BuybackVenue.InvalidPath.selector);
        this.deploy(c);
        c.path = abi.encodePacked(address(cash), uint24(100), address(weth), uint16(3000)); // malformed
        vm.expectRevert(UniswapV3BuybackVenue.InvalidPath.selector);
        this.deploy(c);
        // A cash counted in other decimals than the oracle's unit would misread every reference price.
        c = _config();
        c.cash = IERC20(address(new MockERC20("Eighteen", "E18", 18)));
        c.path = _path(address(c.cash), 100, address(weth), FEE, address(pot));
        vm.expectRevert(UniswapV3BuybackVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.maxSpotDeviationBps = 0;
        vm.expectRevert(UniswapV3BuybackVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.depthBandBps = 0;
        vm.expectRevert(UniswapV3BuybackVenue.InvalidConfig.selector);
        this.deploy(c);
        // The oracle must price the token this venue buys.
        c = _config();
        c.pot = IERC20(address(weth));
        vm.expectRevert(UniswapV3BuybackVenue.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.executor = address(0);
        vm.expectRevert(UniswapV3BuybackVenue.ZeroAddress.selector);
        this.deploy(c);
        // The path is kept exactly as it was checked.
        assertEq(venue.path(), _path(address(cash), 100, address(weth), FEE, address(pot)));
    }

    function test_BV02_VolumeIsPublishedWithEvidenceAndOnlyEverRisesWithinAPeriod() public {
        bytes32 reporterRole = venue.REPORTER_ROLE();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, reporterRole)
        );
        vm.prank(stranger);
        venue.reportVolume(1, 1, uint64(block.timestamp), keccak256("x"));
        vm.startPrank(reporter);
        vm.expectRevert(UniswapV3BuybackVenue.InvalidReport.selector);
        venue.reportVolume(1, 1, uint64(block.timestamp), bytes32(0));
        vm.expectRevert(UniswapV3BuybackVenue.InvalidReport.selector);
        venue.reportVolume(1, 1, uint64(block.timestamp + 1), keccak256("x"));
        venue.reportVolume(1, 500_000e6, uint64(block.timestamp), keccak256("x"));
        vm.expectRevert(abi.encodeWithSelector(UniswapV3BuybackVenue.VolumeWentDown.selector, 1, 400_000e6, 500_000e6));
        venue.reportVolume(1, 400_000e6, uint64(block.timestamp), keccak256("y"));
        vm.expectRevert(UniswapV3BuybackVenue.InvalidReport.selector);
        venue.reportVolume(1, 600_000e6, uint64(block.timestamp - 1), keccak256("y"));
        venue.reportVolume(1, 600_000e6, uint64(block.timestamp), keccak256("y"));
        vm.stopPrank();
        assertEq(venue.observe(1).periodVolume, 600_000e6);
        assertEq(venue.observe(2).periodVolume, 0, "a period nobody reported on has no volume");
        assertEq(venue.volumeOf(1).evidenceHash, keccak256("y"));
    }

    function test_BV03_TheObservationIsTheOraclesAndThePoolsOwn() public {
        _report(1_000_000e6);
        IBuybackVenue.Observation memory o = venue.observe(1);
        PotPriceOracle.Reading memory r = oracle.price(WINDOW);
        assertEq(o.referencePrice, r.unitPerPot, "the mean, in settlement atoms per whole POT");
        assertApproxEqRel(o.referencePrice, 27_306, 2e15);
        assertEq(o.updatedAt, r.updatedAt);
        assertTrue(o.protocolOwned, "the POT pool is the one the protocol's position is in");
        // Depth: the WETH that lifts the price 2%, at the pool's virtual WETH, in settlement atoms.
        uint256 sqrtP = TickPrice.sqrtPriceX96(potTick);
        uint256 virtualWeth =
            address(weth) > address(pot) ? Math.mulDiv(L, sqrtP, 1 << 96) : Math.mulDiv(L, 1 << 96, sqrtP);
        uint256 expected = Math.mulDiv(Math.mulDiv(virtualWeth, 9_950_493_836_207_795, 1e18), 2730.68e6, 1e18);
        assertApproxEqRel(o.depth, expected, 1e12);
    }

    function test_BV04_AMarketBeingMovedIsNotObservedAtAll() public {
        _report(1_000_000e6);
        // Somebody lifts the POT price about 5% for the last few seconds.
        int24 pushed = address(pot) < address(weth) ? potTick + 500 : potTick - 500;
        pool.setState(TickPrice.sqrtPriceX96(pushed), pushed, L);
        vm.warp(block.timestamp + 5);
        vm.expectPartialRevert(UniswapV3BuybackVenue.SpotDeviates.selector);
        venue.observe(1);
        // So the executor refuses before any money moves.
        vm.expectPartialRevert(UniswapV3BuybackVenue.SpotDeviates.selector);
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1_000e6, 0);
    }

    function test_BV05_OnlyTheExecutorBuys() public {
        cash.mint(stranger, 1_000e6);
        vm.startPrank(stranger);
        cash.approve(address(venue), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3BuybackVenue.NotExecutor.selector, stranger));
        venue.buy(1_000e6, 0);
        vm.stopPrank();
    }

    function test_BV06_ABuyThroughTheExecutorRecordsExactlyThisTradesFeeToTheOwnPosition() public {
        _report(1_000_000e6);
        // The position already earned something before this trade; that is not this trade's fee.
        npm.accrueFees(tokenId, 0, 0);
        bool wethIs0 = address(weth) < address(pot);
        npm.accrueFees(tokenId, wethIs0 ? 0.02 ether : 0, wethIs0 ? 0 : 0.02 ether);
        // The trade fills at the reference and pays the position 0.001 WETH.
        uint256 ref = venue.observe(1).referencePrice;
        router.setFillPrice(ref);
        router.setFee(npm, tokenId, wethIs0 ? 0.001 ether : 0, wethIs0 ? 0 : 0.001 ether);
        uint256 vaultWethBefore = weth.balanceOf(address(vault));
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.RewardRestock, IBuybackVenue(address(venue)), 1_000e6, 1);
        // Only the trade's own fee is the rebate, in settlement atoms.
        assertEq(buyback.internalFeeRebateTotal(), Math.mulDiv(0.001 ether, 2730.68e6, 1e18));
        // Both fees went to the vault, where the position's fees always go; the venue kept nothing.
        assertEq(weth.balanceOf(address(vault)) - vaultWethBefore, 0.021 ether);
        assertEq(cash.balanceOf(address(venue)), 0);
        assertEq(IERC20(address(pot)).balanceOf(address(venue)), 0);
        assertEq(cash.allowance(address(venue), address(router)), 0, "no approval is left standing");
        assertEq(IERC20(address(pot)).balanceOf(rewardReserve), (1_000e6 * 1e18) / ref);
        assertEq(oracle.checkpointCount(), 1, "a buy keeps the long-window record current");
    }

    function test_BV07_WithoutTheProtocolsOwnPositionThereIsNoRebate() public {
        UniswapV3BuybackVenue.Config memory c = _config();
        c.polManager = POLManager(address(0));
        UniswapV3BuybackVenue other = this.deploy(c);
        bytes32 reporterRole = other.REPORTER_ROLE();
        vm.startPrank(timelock);
        other.grantRole(reporterRole, reporter);
        buyback.setVenue(IBuybackVenue(address(other)), true);
        vm.stopPrank();
        vm.prank(reporter);
        other.reportVolume(1, 1_000_000e6, uint64(block.timestamp), keccak256("v"));
        assertFalse(other.observe(1).protocolOwned);
        router.setFillPrice(other.observe(1).referencePrice);
        router.setFee(npm, tokenId, 1 ether, 1 ether); // a fee the venue has no position to collect
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(other)), 1_000e6, 1);
        assertEq(buyback.internalFeeRebateTotal(), 0);
    }

    /// @dev The protocol's position is in the 0.3% pool; a venue whose oracle reads the same pair's 1% pool is not
    /// buying in the protocol's own pool, and must not say so.
    function test_BV11_APositionInAnotherPoolIsNotTheProtocolsOwn() public {
        MockV3Pool onePercent =
            MockV3Pool(MockV3Factory(address(npm.factory())).createPool(address(pot), address(weth), 10_000));
        onePercent.initialize(TickPrice.sqrtPriceX96(potTick), potTick);
        onePercent.setState(TickPrice.sqrtPriceX96(potTick), potTick, L);
        onePercent.setBufferSeconds(1 hours);
        PotPriceOracle otherOracle = new PotPriceOracle(
            PotPriceOracle.Config({
                factory: IUniswapV3FactoryLike(address(npm.factory())),
                pot: address(pot),
                weth: address(weth),
                fee: 10_000,
                ethUsd: IChainlinkFeed(address(ethUsd)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                unitDecimals: 6,
                maxFeedAge: 1 days + 1 hours,
                checkpointSpacing: 1 hours
            })
        );
        UniswapV3BuybackVenue.Config memory c = _config();
        c.oracle = otherOracle;
        c.path = _path(address(cash), 100, address(weth), 10_000, address(pot));
        UniswapV3BuybackVenue other = this.deploy(c);
        vm.warp(block.timestamp + 1 hours);
        ethUsd.set(2730.68e8, block.timestamp);
        assertTrue(venue.observe(1).protocolOwned, "the 0.3% venue buys in the protocol's own pool");
        assertFalse(other.observe(1).protocolOwned, "the 1% venue does not, though the manager holds a position");
    }

    function test_BV08_APeriodNobodyReportedOnBuysNothing() public {
        vm.expectRevert(abi.encodeWithSelector(BuybackExecutor.ParticipationExceeded.selector, 1_000e6, 0));
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1_000e6, 0);
    }

    function test_BV09_AStaleFeedStopsTheBuy() public {
        _report(1_000_000e6);
        ethUsd.set(2730.68e8, block.timestamp - 2 days);
        vm.expectPartialRevert(FeedReader.FeedStale.selector);
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1_000e6, 0);
    }

    function test_BV10_ABadFillIsCaughtByTheExecutorOnTheRealizedPrice() public {
        _report(1_000_000e6);
        // The router fills 3% worse than the reference; the executor's cap is 1%.
        uint256 ref = venue.observe(1).referencePrice;
        router.setFillPrice(ref * 103 / 100);
        vm.expectPartialRevert(BuybackExecutor.SlippageExceeded.selector);
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.Burn, IBuybackVenue(address(venue)), 1_000e6, 0);
    }
}
