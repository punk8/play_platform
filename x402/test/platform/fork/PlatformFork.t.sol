// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {EpochManager} from "../../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../../src/platform/GenesisSale.sol";
import {HouseRegistry} from "../../../src/platform/HouseRegistry.sol";
import {SalePOTReserve} from "../../../src/platform/SalePOTReserve.sol";
import {SeatController} from "../../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../../src/platform/SeatPowerController.sol";

interface ITimelock {
    function getMinDelay() external view returns (uint256);
    function hasRole(bytes32 role, address account) external view returns (bool);
    function PROPOSER_ROLE() external view returns (bytes32);
    function EXECUTOR_ROLE() external view returns (bytes32);
    function CANCELLER_ROLE() external view returns (bytes32);
}

interface ISafe {
    function getThreshold() external view returns (uint256);
    function getOwners() external view returns (address[] memory);
    function VERSION() external view returns (string memory);
}

interface IPOTSupplyView {
    function maxSupplyEffective() external view returns (uint256);
    function GENESIS_ALLOCATOR() external view returns (address);
}

interface IGenesisTotal {
    function TOTAL() external view returns (uint256);
}

/// @dev K2-7 fork checks (P3-K2-TEST-DOMAINS-CONTRACT section 5). These run against the **live** Robinhood
/// testnet: the `$POT` deployed on 2026-09-22, its genesis lines, the real `TimelockController` and the real
/// Safe 3/5. They are skipped unless `FORK_RPC_URL` is set, so `forge test` stays offline and deterministic.
///
/// The RPC prunes historical state at roughly 10,000 blocks, so the fork is taken at the head. Pinning to an old
/// block fails with a state-not-found error rather than a wrong answer.
contract PlatformForkTest is Test {
    uint256 internal constant CHAIN_ID = 46630;
    address internal constant POT = 0xF8F9FC11A809Eb9D00D94288eCF15197053E2517;
    address internal constant EPOCHS = 0x408EeB610B37f3B0f1A713f9a270579C2eDceE89;
    address internal constant SALE_PRINCIPAL_LINE = 0x5FF7143Ad8c7cF3Fa27dDD04B63386bED05B5D7F;
    /// @dev The stage-1 reward reserve of the same deployment (card 17), a real holder of this `$POT`.
    address internal constant K1_REWARD_RESERVE = 0xa28Dad74a49c4E16cFA76c3385F1817AeAEE4eAC;
    address internal constant TIMELOCK = 0x66992492b41116FBE42bab2445B995dAAd027e25;
    address internal constant SAFE = 0xCD806df4f178D06354f1079992F499156B2fd067;
    address internal constant SAFE_SINGLETON_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant DEPLOYER_EOA = 0x5C951BeB6243a394bb6E2Eff90A2B270aC2Ce0d7;
    address internal constant GOV_GUARDIAN = 0x74c36C735E43648580408904CF9E15dEDDA7639f;

    uint256 internal constant K = 1_000 ether;
    uint256 internal constant N_CAP = 5_000;
    uint256 internal constant SEATS_FOR_SALE = 1_200;
    uint256 internal constant SOFT_CAP = 300;
    uint256 internal constant PRICE = 0.001 ether;
    uint256 internal constant MIN_LOCK = 1 hours;
    uint256 internal constant EXIT_COOLDOWN = 1 hours;

    bool internal offline;
    address internal buyer = address(0xB0FE4);
    address internal guardian = address(0x6047);
    address[4] internal uses = [address(0x11B0), address(0x2E5E), address(0xB011D), address(0x620)];

    function setUp() public {
        string memory url = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            offline = true;
            return;
        }
        vm.createSelectFork(url);
    }

    modifier onFork() {
        if (offline) {
            vm.skip(true, "set FORK_RPC_URL to run the fork checks; they are an explicit act, not part of CI");
            return;
        }
        _;
    }

    // ============ K1 + K2: the chain and the token are what the parameters say ============

    function test_KF1_TheChainAndTheTokenAreTheOnesTheParametersName() public onFork {
        assertEq(block.chainid, CHAIN_ID, "KF1 this is Robinhood testnet 46630");
        assertGt(POT.code.length, 0, "KF2 the token is deployed");
        assertEq(IERC20Metadata(POT).decimals(), 18, "KF2 $POT is an 18-decimal token");
        assertEq(IERC20Metadata(POT).symbol(), "POT", "KF2 the symbol is the one the params table froze");
        // Genesis minted 8,000,000 under a 10,000,000 cap. This chain has since burned `$POT` for good (the stage-3
        // buyback closeout of 2026-09-23 burned 100), and a burn lowers the supply and the cap together. So what
        // must still hold is the genesis table's total and an unchanged 2,000,000 of issuance headroom.
        assertEq(
            IGenesisTotal(IPOTSupplyView(POT).GENESIS_ALLOCATOR()).TOTAL(),
            8_000_000 ether,
            "KF2 genesis was 8,000,000 (D-K2 plan A)"
        );
        assertEq(
            IPOTSupplyView(POT).maxSupplyEffective() - IERC20(POT).totalSupply(),
            2_000_000 ether,
            "KF2 a burn lowered the supply and the cap together"
        );
        assertLe(IERC20(POT).totalSupply(), 8_000_000 ether, "KF2 nothing was minted after genesis");
        // The sale-principal line is forwarded once and whole (K2-8 did, on 2026-09-22): all of it, or none.
        uint256 line = IERC20(POT).balanceOf(SALE_PRINCIPAL_LINE);
        assertTrue(
            line == 1_500_000 ether || line == 0, "KF2 the sale-principal line holds all of N_genesis x K or none"
        );
    }

    // ============ K4 + K5: governance, read off the live contracts ============

    function test_KF4_TheLiveTimelockIsGovernedTheWayTheDocumentsSay() public onFork {
        ITimelock timelock = ITimelock(TIMELOCK);
        assertGt(TIMELOCK.code.length, 0, "KF4 the Timelock is deployed");
        // A real delay exists. The deployment set 3,600 s and the K2 governance rehearsal's own operation
        // lowered it to 1,800 s, which is the proof that a scheduled operation really executed.
        assertGe(timelock.getMinDelay(), 1_800, "KF4 no operation can be executed instantly");
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), SAFE), "KF4 only the Safe proposes");
        assertTrue(timelock.hasRole(timelock.CANCELLER_ROLE(), SAFE), "KF4 and the Safe can cancel");
        assertTrue(
            timelock.hasRole(timelock.EXECUTOR_ROLE(), SAFE) || timelock.hasRole(timelock.EXECUTOR_ROLE(), address(0)),
            "KF4 a ready operation can be executed"
        );
        assertTrue(timelock.hasRole(bytes32(0), TIMELOCK), "KF4 the Timelock administers itself");
        // And no human address does — not the deployer, not the guardian, not one signer on its own.
        assertFalse(timelock.hasRole(bytes32(0), DEPLOYER_EOA), "KF4 the deployer kept no admin role");
        assertFalse(timelock.hasRole(bytes32(0), GOV_GUARDIAN), "KF4 the guardian is not an admin");
        address[] memory owners = ISafe(SAFE).getOwners();
        for (uint256 i = 0; i < owners.length; i++) {
            assertFalse(timelock.hasRole(bytes32(0), owners[i]), "KF4 no signer administers the Timelock alone");
            assertFalse(timelock.hasRole(timelock.PROPOSER_ROLE(), owners[i]), "KF4 nor proposes alone");
        }
    }

    function test_KF5_TheLiveSafeIsTheThreeOfFiveTheParamsTableNames() public onFork {
        assertEq(ISafe(SAFE).getThreshold(), 3, "KF5 three signatures");
        assertEq(ISafe(SAFE).getOwners().length, 5, "KF5 of five signers");
        // The proxy delegates to the singleton the chain checklist verified, read from its own slot 0.
        address singleton = address(uint160(uint256(vm.load(SAFE, bytes32(0)))));
        assertEq(singleton, SAFE_SINGLETON_L2, "KF5 the proxy points at the verified Safe singleton");
        assertEq(ISafe(SAFE).VERSION(), "1.4.1", "KF5 Safe 1.4.1, as the checklist recorded");
    }

    // ============ K3 + K6: the whole K2 lifecycle against real chain state ============

    /// @dev The K2 contracts are not deployed on any public chain yet — that is K2-8. What this proves is that
    /// they work against the **real** `$POT` bytecode, the **real** genesis balances and the **real** epoch
    /// calendar, rather than against the mocks the local suites use.
    function test_KF3_KF6_TheWholeLifecycleRunsAgainstTheRealTokenAndCalendar() public onFork {
        EpochManager epochs = EpochManager(EPOCHS);
        assertEq(epochs.EPOCH_LENGTH(), 3_600, "the live calendar is one-hour epochs on the test network");
        assertGt(block.timestamp, epochs.T0(), "and it has started");

        address timelock = address(0x71);
        FounderCharter charter = new FounderCharter("Playpot Founder Charter", "HOUSE");
        HouseRegistry registry = new HouseRegistry(timelock, guardian, charter, keccak256("rights-manifest-v1"));
        charter.setRegistry(address(registry));
        SeatController seats =
            new SeatController(timelock, guardian, registry, IERC20(POT), K, N_CAP, MIN_LOCK, EXIT_COOLDOWN);
        GenesisSale sale = new GenesisSale(timelock, registry, seats, epochs);
        SeatPowerController power = new SeatPowerController(timelock, seats, epochs);
        vm.startPrank(timelock);
        seats.grantRole(seats.SALE_ROLE(), address(sale));
        registry.grantRole(registry.REGISTRAR_ROLE(), address(sale));
        seats.setSeatPowerHook(power);
        vm.stopPrank();

        // The sale principal is the chain's own `$POT`, moved with the real token's own `transfer`: from the genesis
        // line while it still holds the line, and from the stage-1 reward reserve once K2-8 has forwarded the line
        // (once and whole, as the TGE will). No balance is invented.
        SalePOTReserve reserve = seats.RESERVE();
        address source =
            IERC20(POT).balanceOf(SALE_PRINCIPAL_LINE) >= SEATS_FOR_SALE * K ? SALE_PRINCIPAL_LINE : K1_REWARD_RESERVE;
        vm.prank(source);
        IERC20(POT).transfer(address(reserve), SEATS_FOR_SALE * K);
        assertEq(IERC20(POT).balanceOf(address(reserve)), SEATS_FOR_SALE * K, "the reserve is funded");

        _freeze(sale, timelock);
        vm.deal(buyer, 100 ether);

        uint256 gasSubscribe = gasleft();
        vm.warp(sale.terms().saleStart);
        vm.prank(buyer);
        sale.subscribe{value: 400 * PRICE}(400, SEATS_FOR_SALE, new bytes32[](0));
        gasSubscribe -= gasleft();

        vm.warp(sale.terms().saleEnd);
        uint256 gasSettle = gasleft();
        sale.settle();
        gasSettle -= gasleft();
        assertEq(uint8(sale.state()), uint8(GenesisSale.State.Settled), "KF3 the sale settled on real state");

        uint256 gasClaim = gasleft();
        vm.prank(buyer);
        uint256 positionId = sale.claim(1);
        gasClaim -= gasleft();
        assertEq(IERC20(POT).balanceOf(address(seats.VAULT())), 400 * K, "KF3 the principal moved as real $POT");

        vm.warp(sale.terms().activationTime);
        uint256 gasActivate = gasleft();
        seats.activate(positionId);
        gasActivate -= gasleft();

        vm.warp(block.timestamp + MIN_LOCK + 1);
        uint256 gasExit = gasleft();
        vm.prank(buyer);
        seats.requestExit(positionId, 400);
        gasExit -= gasleft();

        vm.warp(block.timestamp + EXIT_COOLDOWN + 1);
        uint256 gasWithdraw = gasleft();
        seats.withdraw(positionId);
        gasWithdraw -= gasleft();

        assertEq(IERC20(POT).balanceOf(buyer), 400 * K, "KF3 the principal came back as real $POT");
        assertEq(IERC20(POT).balanceOf(address(seats.VAULT())), 0, "KF3 and the vault is empty again");
        assertGt(power.positionPower(positionId), 0, "KF3 the position earned seat power on the live calendar");

        // KF6: what K2-8 has to fund. Recorded, and bounded loosely so a change is noticed.
        console.log("KF6 gas subscribe   ", gasSubscribe);
        console.log("KF6 gas settle      ", gasSettle);
        console.log("KF6 gas claim       ", gasClaim);
        console.log("KF6 gas activate    ", gasActivate);
        console.log("KF6 gas requestExit ", gasExit);
        console.log("KF6 gas withdraw    ", gasWithdraw);
        uint256 total = gasSubscribe + gasSettle + gasClaim + gasActivate + gasExit + gasWithdraw;
        console.log("KF6 gas lifecycle   ", total);
        assertLt(total, 2_000_000, "KF6 one seat's whole life costs well under two million gas");
    }

    function _freeze(GenesisSale sale, address timelock) internal {
        GenesisSale.Terms memory terms;
        terms.priceWeiPerSeat = PRICE;
        terms.seatsForSale = SEATS_FOR_SALE;
        terms.softCapSeats = SOFT_CAP;
        terms.saleStart = uint64(block.timestamp + 10 minutes);
        terms.saleEnd = uint64(block.timestamp + 1 hours);
        terms.settleBy = uint64(block.timestamp + 2 hours);
        terms.activationTime = uint64(block.timestamp + 2 hours);
        terms.eligibilityRoot = keccak256(abi.encode(buyer, SEATS_FOR_SALE));
        terms.termsHash = keccak256("k2-7-fork-terms");
        for (uint256 i = 0; i < 4; i++) {
            terms.uses[i] = GenesisSale.Use({to: uses[i], bps: 2_500});
        }
        vm.prank(timelock);
        sale.freezeTerms(terms);
    }
}
