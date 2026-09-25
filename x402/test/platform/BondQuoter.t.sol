// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockV3Factory, MockV3Pool} from "./mocks/MockV3.sol";
import {POTToken} from "../../src/platform/POTToken.sol";
import {GenesisAllocator} from "../../src/platform/GenesisAllocator.sol";
import {BondDepository} from "../../src/platform/BondDepository.sol";
import {IssuanceController} from "../../src/platform/IssuanceController.sol";
import {IChainlinkFeed} from "../../src/platform/interfaces/IChainlinkFeed.sol";
import {IUniswapV3FactoryLike} from "../../src/platform/interfaces/IUniswapV3.sol";
import {PotPriceOracle} from "../../src/platform/oracles/PotPriceOracle.sol";
import {OracleBondQuoter} from "../../src/platform/oracles/OracleBondQuoter.sol";
import {TickPrice} from "../../src/platform/lib/TickPrice.sol";

/// @dev The bond quoter: quotes published from the oracle and nothing else, over at least thirty days, only for a
/// market deep enough and an asset priced from the same reading.
contract BondQuoterTest is Test {
    uint32 constant WINDOW = 30 days;
    uint128 constant L = 5e22;

    address internal timelock = address(0x71);
    address internal treasury = address(0x7EA5);
    address internal stranger = address(0x5713);

    MockERC20 internal usdg;
    MockERC20 internal weth;
    MockERC20 internal other;
    POTToken internal pot;
    MockV3Factory internal factory;
    MockV3Pool internal pool;
    MockChainlinkFeed internal ethUsd;
    PotPriceOracle internal oracle;
    BondDepository internal bonds;
    OracleBondQuoter internal quoter;
    int24 internal potTick;
    uint64 internal usdgProgram;
    uint64 internal wethProgram;
    uint64 internal otherProgram;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdg = new MockERC20("Global Dollar", "USDG", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        other = new MockERC20("Other", "OTH", 18);
        GenesisAllocator.Line[] memory table = new GenesisAllocator.Line[](1);
        table[0] = GenesisAllocator.Line(treasury, 8_000_000e18);
        pot = new POTToken("Playpot", "POT", 8_000_000e18, 10_000_000e18, timelock, table, keccak256(abi.encode(table)));
        GenesisAllocator(pot.GENESIS_ALLOCATOR()).distribute();
        potTick = address(pot) < address(weth) ? int24(-115_135) : int24(115_135);

        factory = new MockV3Factory();
        pool = MockV3Pool(factory.createPool(address(pot), address(weth), 3000));
        pool.initialize(TickPrice.sqrtPriceX96(potTick), potTick);
        pool.setState(TickPrice.sqrtPriceX96(potTick), potTick, L);
        pool.setBufferSeconds(40 days);
        ethUsd = new MockChainlinkFeed(8, 2730.68e8);
        oracle = new PotPriceOracle(
            PotPriceOracle.Config({
                factory: IUniswapV3FactoryLike(address(factory)),
                pot: address(pot),
                weth: address(weth),
                fee: 3000,
                ethUsd: IChainlinkFeed(address(ethUsd)),
                unitUsd: IChainlinkFeed(address(0)),
                sequencer: IChainlinkFeed(address(0)),
                sequencerGrace: 0,
                unitDecimals: 6,
                maxFeedAge: 1 days + 1 hours,
                checkpointSpacing: 1 hours
            })
        );
        // The issuance controller is never called by quoting; any address stands in for it here.
        bonds = new BondDepository(timelock, pot, IssuanceController(address(0x155)), treasury);
        quoter = new OracleBondQuoter(_config());
        bytes32 programRole = bonds.PROGRAM_ROLE();
        bytes32 quoterRole = bonds.QUOTER_ROLE();
        vm.startPrank(timelock);
        bonds.grantRole(programRole, timelock);
        bonds.grantRole(quoterRole, address(quoter));
        uint64 opens = uint64(block.timestamp);
        usdgProgram = bonds.openProgram(IERC20(address(usdg)), 6, 500, 14 days, 100_000e18, opens, opens + 90 days);
        wethProgram = bonds.openProgram(IERC20(address(weth)), 18, 500, 14 days, 100_000e18, opens, opens + 90 days);
        otherProgram = bonds.openProgram(IERC20(address(other)), 18, 500, 14 days, 100_000e18, opens, opens + 90 days);
        vm.stopPrank();
        // Thirty days of market, with the feed kept current.
        vm.warp(block.timestamp + 30 days);
        ethUsd.set(2730.68e8, block.timestamp);
    }

    function _config() internal view returns (OracleBondQuoter.Config memory) {
        return OracleBondQuoter.Config({
            bonds: bonds,
            oracle: oracle,
            unit: address(usdg),
            window: WINDOW,
            validity: 1 hours,
            minDepth: 1_000e6,
            depthBandBps: 200
        });
    }

    /// @dev forge 1.8 deployCode trap: reverting constructions go through an external helper.
    function deploy(OracleBondQuoter.Config memory c) external returns (OracleBondQuoter) {
        return new OracleBondQuoter(c);
    }

    function test_BQ01_TheWindowIsNeverUnderThirtyDaysAndThePotIsTheBondsOwn() public {
        OracleBondQuoter.Config memory c = _config();
        c.window = 30 days - 1;
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.minDepth = 0;
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.depthBandBps = 0;
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.depthBandBps = 10_001;
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.unit = address(new MockERC20("Eighteen", "E18", 18));
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.bonds = new BondDepository(timelock, POTToken(address(0xB0B)), IssuanceController(address(0x155)), treasury);
        vm.expectRevert(OracleBondQuoter.InvalidConfig.selector);
        this.deploy(c);
        c = _config();
        c.oracle = PotPriceOracle(address(0));
        vm.expectRevert(OracleBondQuoter.ZeroAddress.selector);
        this.deploy(c);
    }

    function test_BQ02_AQuoteIsTheOraclesReadingAndNothingElse() public {
        vm.prank(stranger); // permissionless: the caller pays the gas and chooses nothing
        BondDepository.Quote memory q = quoter.refresh(wethProgram);
        PotPriceOracle.Reading memory r = oracle.price(WINDOW);
        assertEq(q.referencePrice, r.unitPerPot);
        assertApproxEqRel(q.referencePrice, 27_306, 2e15);
        assertEq(q.assetPrice, 2730.68e6, "WETH at the same Chainlink answer, in settlement atoms");
        assertEq(q.observationWindow, WINDOW, "the window actually observed");
        assertEq(q.expiresAt, block.timestamp + 1 hours);
        assertTrue(q.evidenceHash != bytes32(0));
        BondDepository.Quote memory stored = bonds.quoteOf(wethProgram);
        assertEq(stored.referencePrice, q.referencePrice);
        assertEq(stored.evidenceHash, q.evidenceHash);
        // The settlement asset itself: one whole unit is its own decimals' worth of atoms.
        assertEq(quoter.refresh(usdgProgram).assetPrice, 1e6);
    }

    function test_BQ03_AnAssetItCannotPriceFromTheSameReadingIsRefused() public {
        vm.expectRevert(abi.encodeWithSelector(OracleBondQuoter.UnsupportedAsset.selector, address(other)));
        quoter.refresh(otherProgram);
        vm.expectRevert(abi.encodeWithSelector(OracleBondQuoter.UnknownProgram.selector, uint64(99)));
        quoter.refresh(99);
    }

    function test_BQ04_AThinMarketGetsNoQuote() public {
        // A hundredth of the liquidity: about $43 of depth within 2%, under the $1,000 floor.
        pool.setState(TickPrice.sqrtPriceX96(potTick), potTick, L / 100);
        vm.expectPartialRevert(OracleBondQuoter.TooThin.selector);
        quoter.refresh(wethProgram);
    }

    function test_BQ05_AMarketYoungerThanTheWindowGetsNoQuote() public {
        // Only nine days of buffer and no checkpoints: thirty days cannot be observed yet.
        pool.setBufferSeconds(9 days);
        vm.expectRevert(abi.encodeWithSelector(PotPriceOracle.ObservationTooShort.selector, uint32(0), WINDOW));
        quoter.refresh(wethProgram);
    }

    function test_BQ06_AQuoteNeverOutlivesTheFeedAnswerInIt() public {
        // The feed answered 25 hours ago; the oracle accepts 25 hours and one: the quote may live one more hour at
        // most, and here it is capped below its own validity.
        ethUsd.set(2730.68e8, block.timestamp - 1 days - 30 minutes);
        BondDepository.Quote memory q = quoter.refresh(wethProgram);
        assertEq(q.expiresAt, block.timestamp + 30 minutes);
    }

    /// @dev A window the pool's buffer does not reach is read from the oracle's checkpoints and covers at least the
    /// window; the quote carries how long was actually observed, not the window it asked for.
    function test_BQ08_AQuoteCarriesTheWindowActuallyObserved() public {
        pool.setBufferSeconds(1 hours);
        oracle.poke();
        vm.warp(block.timestamp + 30 days + 5 hours);
        ethUsd.set(2730.68e8, block.timestamp);
        BondDepository.Quote memory q = quoter.refresh(wethProgram);
        assertEq(
            q.observationWindow, 30 days + 5 hours, "the checkpoint it read from is five hours older than the window"
        );
        assertEq(q.observationWindow, oracle.price(WINDOW).observed);
    }

    function test_BQ07_OnlyTheQuoterWritesQuotes() public {
        (BondDepository.Quote memory q,) = quoter.quoteFor(wethProgram);
        bytes32 role = bonds.QUOTER_ROLE();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role)
        );
        vm.prank(stranger);
        bonds.setQuote(wethProgram, q);
    }
}
