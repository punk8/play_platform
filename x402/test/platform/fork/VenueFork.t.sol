// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {POTToken} from "../../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../../src/platform/GenesisAllocator.sol";
import {MarketLiquidityVault} from "../../../src/platform/MarketLiquidityVault.sol";
import {POLManager} from "../../../src/platform/POLManager.sol";
import {CapitalAllocationPolicy} from "../../../src/platform/CapitalAllocationPolicy.sol";
import {BuybackExecutor} from "../../../src/platform/BuybackExecutor.sol";
import {MockPurchasedPotLedger} from "../mocks/MockPurchasedPotLedger.sol";
import {IBuybackVenue} from "../../../src/platform/interfaces/IBuybackVenue.sol";
import {IPositionManager} from "../../../src/platform/interfaces/IPositionManager.sol";
import {IChainlinkFeed} from "../../../src/platform/interfaces/IChainlinkFeed.sol";
import {
    ISwapRouter02Like,
    IUniswapV3FactoryLike,
    IUniswapV3PoolLike
} from "../../../src/platform/interfaces/IUniswapV3.sol";
import {PotPriceOracle} from "../../../src/platform/oracles/PotPriceOracle.sol";
import {TickPrice} from "../../../src/platform/lib/TickPrice.sol";
import {UniswapV3BuybackVenue} from "../../../src/platform/venues/UniswapV3BuybackVenue.sol";
import {BondDepository} from "../../../src/platform/BondDepository.sol";
import {IssuanceController} from "../../../src/platform/IssuanceController.sol";
import {OracleBondQuoter} from "../../../src/platform/oracles/OracleBondQuoter.sol";

/// @dev The venue adapters against what is actually deployed on Robinhood Chain mainnet (4663): the Uniswap V3
/// factory, position manager and SwapRouter02, WETH9, USDG and its WETH pools, and Chainlink's ETH/USD feed. The POT
/// is a fresh `POTToken` deployed inside the fork, so nothing here touches a real balance.
///
/// Skipped unless `MAINNET_FORK_RPC_URL` is set, so `forge test` stays offline and deterministic:
///   MAINNET_FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com forge test --match-contract VenueForkTest
/// The fork is taken at the head; anvil cannot fork this chain, forge's in-process fork can.
contract VenueForkTest is Test {
    address internal constant FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address internal constant NPM = 0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3;
    address internal constant ROUTER = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant ETH_USD = 0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9;
    address internal constant USDG_USD = 0x61B7e5650328764B076A108EFF5fa7282a1B9aD2;
    uint24 internal constant FEE = 3000;
    uint256 internal constant POOL_POT = 10_000_000e18;
    uint256 internal constant POOL_WETH = 100 ether;

    bool internal offline;
    address internal timelock = address(0x71);
    address internal guardian = address(0x6047);
    address internal treasury = address(0x7EA5);
    address internal operator = address(0xE8);
    address internal reporter = address(0x4E9);
    address internal trader = address(0x7EADE5);
    address internal rewardReserve = address(0xEE5E);
    address internal partnerReserve = address(0xBA57);

    POTToken internal pot;
    MarketLiquidityVault internal vault;
    POLManager internal pol;
    PotPriceOracle internal oracle;
    int24 internal potTick;
    uint160 internal price;

    function setUp() public {
        string memory url = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            offline = true;
            return;
        }
        vm.createSelectFork(url);
        assertEq(block.chainid, 4663, "the fork is Robinhood Chain mainnet");

        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, 20_000_000e18);
        pot =
            new POTToken("Playpot", "POT", 20_000_000e18, 30_000_000e18, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();
        // 1e-5 WETH per POT: ten million POT against a hundred WETH.
        potTick = address(pot) < WETH ? int24(-115_135) : int24(115_135);
        price = TickPrice.sqrtPriceX96(potTick);

        (address t0, address t1) = address(pot) < WETH ? (address(pot), WETH) : (WETH, address(pot));
        vault = new MarketLiquidityVault(IPositionManager(NPM), IERC20(t0), IERC20(t1));
        pol = new POLManager(timelock, guardian, vault);
        vault.setManager(address(pol));
        vm.prank(treasury);
        pot.transfer(address(vault), POOL_POT);
        deal(WETH, address(vault), POOL_WETH);

        oracle = new PotPriceOracle(
            PotPriceOracle.Config({
                factory: IUniswapV3FactoryLike(FACTORY),
                pot: address(pot),
                weth: WETH,
                fee: FEE,
                ethUsd: IChainlinkFeed(ETH_USD),
                unitUsd: IChainlinkFeed(USDG_USD),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                unitDecimals: 6,
                maxFeedAge: 1 days + 1 hours,
                checkpointSpacing: 1 hours
            })
        );
    }

    modifier onFork() {
        if (offline) {
            vm.skip(true, "set MAINNET_FORK_RPC_URL to run the chain 4663 fork checks; they are an explicit act");
            return;
        }
        _;
    }

    function _terms() internal view returns (POLManager.PoolTerms memory) {
        (address t0, address t1) = address(pot) < WETH ? (address(pot), WETH) : (WETH, address(pot));
        return POLManager.PoolTerms({
            token0: t0,
            token1: t1,
            fee: FEE,
            tickLower: -887_220,
            tickUpper: 887_220,
            amount0: t0 == address(pot) ? POOL_POT : POOL_WETH,
            amount1: t1 == address(pot) ? POOL_POT : POOL_WETH,
            amount0Min: (t0 == address(pot) ? POOL_POT : POOL_WETH) * 99 / 100,
            amount1Min: (t1 == address(pot) ? POOL_POT : POOL_WETH) * 99 / 100,
            sqrtPriceX96: price,
            sqrtPriceMinX96: price - price / 100,
            sqrtPriceMaxX96: price + price / 100,
            observationCardinalityNext: 200,
            termsHash: keccak256("fork pool terms")
        });
    }

    function _open() internal returns (uint256 tokenId) {
        vm.startPrank(timelock);
        pol.freezePoolTerms(_terms());
        tokenId = pol.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _later(uint256 secs) internal {
        vm.warp(block.timestamp + secs);
        vm.roll(block.number + secs * 10);
    }

    function _unitPerWeth() internal view returns (uint256) {
        (, int256 eth,,,) = IChainlinkFeed(ETH_USD).latestRoundData();
        (, int256 unit,,,) = IChainlinkFeed(USDG_USD).latestRoundData();
        return Math.mulDiv(uint256(eth), 1e6, uint256(unit));
    }

    function test_FK01_ThePoolIsCreatedAtTheFrozenPriceOnTheRealFactory() public onFork {
        assertEq(IUniswapV3FactoryLike(FACTORY).getPool(address(pot), WETH, FEE), address(0), "no pool before");
        uint256 tokenId = _open();
        address p = IUniswapV3FactoryLike(FACTORY).getPool(address(pot), WETH, FEE);
        assertEq(pol.pool(), p);
        (uint160 sqrtP,,,, uint16 next,,) = IUniswapV3PoolLike(p).slot0();
        assertEq(sqrtP, price, "exactly the frozen price");
        assertEq(next, 200, "and the buffer the terms asked for");
        assertEq(IERC721Like(NPM).ownerOf(tokenId), address(vault), "the position is the vault's");
        assertLt(IERC20(WETH).balanceOf(address(vault)), POOL_WETH / 100, "the assets went into the pool");
        assertEq(IERC20(WETH).balanceOf(address(pol)), 0);
        assertEq(IERC20(address(pot)).balanceOf(address(pol)), 0);
    }

    function test_FK02_APoolSomebodyElseCreatedAtAnotherPriceIsRefused() public onFork {
        (address t0, address t1) = address(pot) < WETH ? (address(pot), WETH) : (WETH, address(pot));
        vm.prank(trader);
        IPositionManager(NPM).createAndInitializePoolIfNecessary(t0, t1, FEE, price * 2);
        vm.startPrank(timelock);
        pol.freezePoolTerms(_terms());
        vm.expectRevert(
            abi.encodeWithSelector(
                POLManager.PoolPriceOutOfBounds.selector, price * 2, price - price / 100, price + price / 100
            )
        );
        pol.openInitialPosition(block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(IERC20(WETH).balanceOf(address(vault)), POOL_WETH, "nothing left the vault");
    }

    function test_FK03_TheOracleReadsTheRealPoolAndTheRealFeeds() public onFork {
        _open();
        _later(30 minutes);
        PotPriceOracle.Reading memory r = oracle.price(30 minutes);
        assertEq(r.observed, 30 minutes, "read from the pool's own buffer, exactly");
        assertEq(r.meanTick, potTick);
        assertApproxEqRel(r.wethPerPot, 1e13, 1e15, "1e-5 WETH per POT");
        assertEq(r.unitPerWeth, _unitPerWeth(), "Chainlink ETH/USD over USDG/USD, in USDG atoms");
        assertEq(r.unitPerPot, Math.mulDiv(r.wethPerPot, r.unitPerWeth, 1e18));
        // A window longer than the pool has existed is refused, with what is available, until checkpoints exist.
        vm.expectRevert(abi.encodeWithSelector(PotPriceOracle.ObservationTooShort.selector, uint32(0), uint32(2 hours)));
        oracle.twap(2 hours);
    }

    function test_FK04_ATradersPushMovesTheSpotAndBarelyTheMean() public onFork {
        _open();
        _later(30 minutes);
        oracle.poke();
        // A trader buys about 10% of the pool's WETH worth of POT.
        deal(WETH, trader, 10 ether);
        vm.startPrank(trader);
        IERC20(WETH).approve(ROUTER, 10 ether);
        ISwapRouter02Like(ROUTER)
            .exactInput(
                ISwapRouter02Like.ExactInputParams({
                    path: abi.encodePacked(WETH, FEE, address(pot)),
                    recipient: trader,
                    amountIn: 10 ether,
                    amountOutMinimum: 1
                })
            );
        vm.stopPrank();
        _later(60);
        (uint256 spot,) = oracle.spotWethPerPot();
        (uint256 mean,,,) = oracle.wethPerPot(30 minutes);
        assertGt(spot, 1.2e13, "the spot moved about 21%");
        assertLt(mean, 1.02e13, "the half-hour mean moved about 1%");
        // After two hours of checkpoints, a two-hour window is answerable from them.
        _later(1 hours);
        oracle.poke();
        _later(1 hours);
        (,, uint32 observed) = oracle.twap(2 hours);
        assertGe(observed, 2 hours);
    }

    function test_FK05_ABuybackOnTheRealRouterRecordsTheFeeItPaidTheProtocolsOwnPosition() public onFork {
        _open();
        _later(30 minutes);
        CapitalAllocationPolicy policy = new CapitalAllocationPolicy(timelock);
        BuybackExecutor buyback = new BuybackExecutor(
            timelock,
            IERC20(USDG),
            ERC20Burnable(address(pot)),
            policy,
            new MockPurchasedPotLedger(),
            rewardReserve,
            address(vault),
            partnerReserve
        );
        UniswapV3BuybackVenue venue = new UniswapV3BuybackVenue(
            timelock,
            UniswapV3BuybackVenue.Config({
                executor: address(buyback),
                router: ISwapRouter02Like(ROUTER),
                cash: IERC20(USDG),
                pot: IERC20(address(pot)),
                oracle: oracle,
                path: abi.encodePacked(USDG, uint24(100), WETH, FEE, address(pot)),
                twapWindow: 30 minutes,
                maxSpotDeviationBps: 200,
                depthBandBps: 200,
                polManager: pol
            })
        );
        bytes32 budgetRole = policy.BUDGET_ROLE();
        bytes32 policyExecutorRole = policy.EXECUTOR_ROLE();
        bytes32 executorRole = buyback.EXECUTOR_ROLE();
        bytes32 reporterRole = venue.REPORTER_ROLE();
        vm.startPrank(timelock);
        policy.grantRole(budgetRole, timelock);
        policy.grantRole(policyExecutorRole, address(buyback));
        buyback.grantRole(executorRole, operator);
        buyback.setVenue(IBuybackVenue(address(venue)), true);
        venue.grantRole(reporterRole, reporter);
        buyback.setLimits(
            BuybackExecutor.Limits({
                maxBatch: 10_000e6,
                minDepth: 1_000e6,
                maxSlippageBps: 150,
                maxParticipationBps: 1000,
                maxPriceAge: 1 days + 1 hours
            })
        );
        policy.setPolicy(1, 100_000e6, 0, 0);
        policy.openPeriod(
            1,
            CapitalAllocationPolicy.PeriodInput({
                surplus: 100_000e6, approvedCosts: 0, lossToRecover: 0, cashFloor: 0, evidenceHash: keccak256("p1")
            })
        );
        vm.stopPrank();
        vm.prank(reporter);
        venue.reportVolume(1, 1_000_000e6, uint64(block.timestamp), keccak256("swap events"));
        deal(USDG, address(buyback), 5_000e6);

        IBuybackVenue.Observation memory o = venue.observe(1);
        assertTrue(o.protocolOwned);
        assertGt(o.depth, 2_000e6, "about 1 WETH of 2% depth against a hundred WETH of pool");
        uint256 vaultWethBefore = IERC20(WETH).balanceOf(address(vault));
        uint256 minOut = Math.mulDiv(1_000e6, 1e18, o.referencePrice) * 98 / 100;
        vm.prank(operator);
        buyback.execute(1, BuybackExecutor.Destination.RewardRestock, IBuybackVenue(address(venue)), 1_000e6, minOut);

        uint256 bought = IERC20(address(pot)).balanceOf(rewardReserve);
        assertGe(bought, minOut, "POT reached the reward reserve");
        // The vault's WETH grew by exactly the fee the protocol's position earned on the POT hop, and that is
        // the rebate, converted at the same Chainlink reading.
        uint256 feeWeth = IERC20(WETH).balanceOf(address(vault)) - vaultWethBefore;
        assertGt(feeWeth, 0);
        (uint256 unitPerWeth,) = oracle.unitPerWeth();
        assertEq(buyback.internalFeeRebateTotal(), Math.mulDiv(feeWeth, unitPerWeth, 1e18));
        // About 0.3% of the WETH that went into the POT pool: 1,000 USDG is about 0.37 WETH at today's price.
        assertApproxEqRel(buyback.internalFeeRebateTotal(), 3e6, 0.1e18);
        assertEq(IERC20(USDG).balanceOf(address(venue)), 0);
        assertEq(IERC20(USDG).allowance(address(venue), ROUTER), 0);
        assertEq(oracle.checkpointCount(), 1, "the buy wrote the first checkpoint");
    }

    function test_FK06_AThirtyDayBondQuoteFromTheRealPool() public onFork {
        _open();
        _later(30 days + 1 hours);
        // Thirty days on, the fork's feeds are as old as the fork; answer them as if they had kept publishing.
        (uint80 id, int256 eth,,,) = IChainlinkFeed(ETH_USD).latestRoundData();
        vm.mockCall(
            ETH_USD,
            abi.encodeWithSelector(IChainlinkFeed.latestRoundData.selector),
            abi.encode(id, eth, block.timestamp, block.timestamp, id)
        );
        (uint80 uid, int256 unit,,,) = IChainlinkFeed(USDG_USD).latestRoundData();
        vm.mockCall(
            USDG_USD,
            abi.encodeWithSelector(IChainlinkFeed.latestRoundData.selector),
            abi.encode(uid, unit, block.timestamp, block.timestamp, uid)
        );
        BondDepository bonds = new BondDepository(timelock, pot, IssuanceController(address(0x155)), treasury);
        OracleBondQuoter quoter = new OracleBondQuoter(
            OracleBondQuoter.Config({
                bonds: bonds,
                oracle: oracle,
                unit: USDG,
                window: 30 days,
                validity: 1 hours,
                minDepth: 1_000e6,
                depthBandBps: 200
            })
        );
        bytes32 programRole = bonds.PROGRAM_ROLE();
        bytes32 quoterRole = bonds.QUOTER_ROLE();
        vm.startPrank(timelock);
        bonds.grantRole(programRole, timelock);
        bonds.grantRole(quoterRole, address(quoter));
        uint64 program = bonds.openProgram(
            IERC20(WETH), 18, 500, 14 days, 100_000e18, uint64(block.timestamp), uint64(block.timestamp + 30 days)
        );
        vm.stopPrank();
        BondDepository.Quote memory q = quoter.refresh(program);
        assertGe(q.observationWindow, 30 days, "thirty days of the real pool");
        assertEq(q.assetPrice, _unitPerWeth());
        assertApproxEqRel(q.referencePrice, Math.mulDiv(1e13, _unitPerWeth(), 1e18), 1e15);
        assertEq(bonds.quoteOf(program).evidenceHash, q.evidenceHash);
    }
}

interface IERC721Like {
    function ownerOf(uint256 tokenId) external view returns (address);
}
