// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {EpochManager} from "../../../src/platform/EpochManager.sol";
import {FounderCharter} from "../../../src/platform/FounderCharter.sol";
import {GenesisSale} from "../../../src/platform/GenesisSale.sol";
import {HouseRegistry} from "../../../src/platform/HouseRegistry.sol";
import {SeatController} from "../../../src/platform/SeatController.sol";
import {SeatPowerController} from "../../../src/platform/SeatPowerController.sol";
import {MerkleLib} from "../utils/MerkleLib.sol";

/// @dev The one handler that drives the whole K2 stack (K2-7 domain D4). Every action wraps its call in
/// `try/catch`: the handler itself must never revert, so the campaign can run with `fail_on_revert = true` and
/// a revert escaping here is a harness bug. Every success is counted and every revert selector is recorded, so
/// the campaign can be shown not to have been vacuous and every refusal can be shown to be a named error.
contract SeatStackHandler is Test {
    MockERC20 public immutable POT;
    FounderCharter public immutable CHARTER;
    HouseRegistry public immutable REGISTRY;
    SeatController public immutable SEATS;
    EpochManager public immutable EPOCHS;
    GenesisSale public immutable SALE;
    SeatPowerController public immutable POWER;

    address public immutable TIMELOCK;
    address public immutable GUARDIAN;
    address public immutable RELEASE_SINK;

    uint256 public constant ACTOR_COUNT = 5;
    address[ACTOR_COUNT] public actors;
    uint256[ACTOR_COUNT] public caps;
    bytes32[] internal _leaves;

    /// @notice Successes per action, so a run that achieved nothing can be told from one that did.
    mapping(bytes32 action => uint256) public ok;
    mapping(bytes32 action => uint256) public failures;
    /// @notice The largest stored seat power ever seen for a position: what a decrease would have to fall below.
    mapping(uint256 positionId => uint256) public powerHighWater;
    /// @notice Every distinct revert selector the stack produced, in the order first seen.
    bytes4[] public seen;
    mapping(bytes4 selector => bool) public seenBefore;
    /// @notice Where the last unexpected-looking revert came from, for the failure message.
    bytes32 public lastFailedAction;

    /// @dev Only what cannot be derived is passed: twelve constructor parameters, two of them fixed arrays, is a
    /// stack-too-deep in the generated decoder. Everything else is read off the sale and the ledger.
    constructor(
        GenesisSale sale,
        SeatPowerController power,
        address[3] memory roles,
        address[ACTOR_COUNT] memory actors_,
        uint256[ACTOR_COUNT] memory caps_
    ) {
        SALE = sale;
        POWER = power;
        SeatController seats = sale.SEATS();
        HouseRegistry registry = sale.REGISTRY();
        SEATS = seats;
        REGISTRY = registry;
        EPOCHS = sale.EPOCHS();
        POT = MockERC20(address(seats.TOKEN()));
        CHARTER = registry.CHARTER();
        TIMELOCK = roles[0];
        GUARDIAN = roles[1];
        RELEASE_SINK = roles[2];
        actors = actors_;
        caps = caps_;
        for (uint256 i = 0; i < ACTOR_COUNT; i++) {
            _leaves.push(keccak256(abi.encode(actors_[i], caps_[i])));
        }
    }

    // ============ the eligibility list ============

    function leaves() external view returns (bytes32[] memory) {
        return _leaves;
    }

    function eligibilityRoot() external view returns (bytes32 root) {
        bytes32[] memory copy = _copyLeaves();
        (root,) = MerkleLib.build(copy, 0);
    }

    function proofFor(uint256 index) public view returns (bytes32[] memory proof) {
        bytes32[] memory copy = _copyLeaves();
        (, proof) = MerkleLib.build(copy, index);
    }

    // ============ actions ============

    /// @notice Time is the handler's own lever: a single run must be able to reach the sale window, the
    /// settlement, the minimum lock, the cooldown and several epoch edges.
    modifier tracked() {
        _;
        _sync();
    }

    function warp(uint256 seed) external tracked {
        vm.warp(block.timestamp + bound(seed, 1 hours, 2 days));
        ok["warp"] += 1;
    }

    function subscribe(uint256 actorSeed, uint256 seatSeed) external tracked {
        uint256 index = bound(actorSeed, 0, ACTOR_COUNT - 1);
        uint256 seats = bound(seatSeed, 1, caps[index]);
        uint256 due = seats * _price();
        address actor = actors[index];
        vm.prank(actor);
        try SALE.subscribe{value: due}(seats, caps[index], proofFor(index)) {
            ok["subscribe"] += 1;
        } catch (bytes memory reason) {
            _record("subscribe", reason);
        }
    }

    function settle() external tracked {
        try SALE.settle() {
            ok["settle"] += 1;
        } catch (bytes memory reason) {
            _record("settle", reason);
        }
    }

    function withdrawUse(uint256 indexSeed) external tracked {
        uint256 index = bound(indexSeed, 0, 3);
        try SALE.withdrawUse(index) {
            ok["withdrawUse"] += 1;
        } catch (bytes memory reason) {
            _record("withdrawUse", reason);
        }
    }

    function claim(uint256 allocSeed) external tracked {
        uint256 count = SALE.allocationCount();
        if (count == 0) return;
        uint256 id = bound(allocSeed, 1, count);
        address subscriber = _subscriber(id);
        vm.prank(subscriber);
        try SALE.claim(id) {
            ok["claim"] += 1;
        } catch (bytes memory reason) {
            _record("claim", reason);
        }
    }

    function refund(uint256 allocSeed) external tracked {
        uint256 count = SALE.allocationCount();
        if (count == 0) return;
        uint256 id = bound(allocSeed, 1, count);
        address subscriber = _subscriber(id);
        vm.prank(subscriber);
        try SALE.refund(id) {
            ok["refund"] += 1;
        } catch (bytes memory reason) {
            _record("refund", reason);
        }
    }

    function activate(uint256 posSeed) external tracked {
        uint256 count = SEATS.positionCount();
        if (count == 0) return;
        uint256 id = bound(posSeed, 1, count);
        try SEATS.activate(id) {
            ok["activate"] += 1;
        } catch (bytes memory reason) {
            _record("activate", reason);
        }
    }

    function requestExit(uint256 posSeed, uint256 seatSeed) external tracked {
        uint256 count = SEATS.positionCount();
        if (count == 0) return;
        uint256 id = bound(posSeed, 1, count);
        (uint256 held, address owner) = _heldAndOwner(id);
        uint256 want = bound(seatSeed, 1, held);
        vm.prank(owner);
        try SEATS.requestExit(id, want) {
            ok["requestExit"] += 1;
        } catch (bytes memory reason) {
            _record("requestExit", reason);
        }
    }

    function withdraw(uint256 posSeed) external tracked {
        uint256 count = SEATS.positionCount();
        if (count == 0) return;
        uint256 id = bound(posSeed, 1, count);
        try SEATS.withdraw(id) {
            ok["withdraw"] += 1;
        } catch (bytes memory reason) {
            _record("withdraw", reason);
        }
    }

    function poke(uint256 posSeed) external tracked {
        uint256 count = SEATS.positionCount();
        if (count == 0) return;
        uint256 id = bound(posSeed, 1, count);
        try POWER.poke(id) {
            ok["poke"] += 1;
        } catch (bytes memory reason) {
            _record("poke", reason);
        }
    }

    function releaseUnsold(uint256 amountSeed) external tracked {
        uint256 spare = POT.balanceOf(address(SEATS.RESERVE())) - SEATS.RESERVE().unclaimedSalePOT();
        uint256 amount = bound(amountSeed, 1, spare == 0 ? 1 : spare);
        vm.prank(TIMELOCK);
        try SEATS.releaseUnsoldSalePOT(RELEASE_SINK, amount) {
            ok["releaseUnsold"] += 1;
        } catch (bytes memory reason) {
            _record("releaseUnsold", reason);
        }
    }

    function pauseLedger() external tracked {
        vm.prank(GUARDIAN);
        try SEATS.pause() {
            ok["pauseLedger"] += 1;
        } catch (bytes memory reason) {
            _record("pauseLedger", reason);
        }
    }

    function unpauseLedger() external tracked {
        vm.prank(TIMELOCK);
        try SEATS.unpause() {
            ok["unpauseLedger"] += 1;
        } catch (bytes memory reason) {
            _record("unpauseLedger", reason);
        }
    }

    // ============ what the campaign reached ============

    function seenCount() external view returns (uint256) {
        return seen.length;
    }

    function totalOk() external view returns (uint256 total) {
        bytes32[13] memory names = actionNames();
        for (uint256 i = 0; i < names.length; i++) {
            total += ok[names[i]];
        }
    }

    /// @notice Everything the handler tried, whether it succeeded or was refused.
    function totalAttempts() external view returns (uint256 total) {
        bytes32[13] memory names = actionNames();
        for (uint256 i = 0; i < names.length; i++) {
            total += ok[names[i]] + failures[names[i]];
        }
    }

    function actionNames() public pure returns (bytes32[13] memory) {
        return [
            bytes32("warp"),
            "subscribe",
            "settle",
            "withdrawUse",
            "claim",
            "refund",
            "activate",
            "requestExit",
            "withdraw",
            "poke",
            "releaseUnsold",
            "pauseLedger",
            "unpauseLedger"
        ];
    }

    // ============ internals ============

    function _copyLeaves() internal view returns (bytes32[] memory copy) {
        copy = new bytes32[](_leaves.length);
        for (uint256 i = 0; i < _leaves.length; i++) {
            copy[i] = _leaves[i];
        }
    }

    /// @dev One tiny frame per struct decode: `Terms` carries a nested `Use[4]`, and its decoder needs most of
    /// a stack on its own. Reading it inside an action function is a stack-too-deep at compile time.
    function _price() internal view returns (uint256) {
        return SALE.terms().priceWeiPerSeat;
    }

    function _subscriber(uint256 id) internal view returns (address) {
        return SALE.allocationOf(id).subscriber;
    }

    /// @dev Its own frame: decoding a ten-field struct from returndata needs most of a stack on its own.
    function _heldAndOwner(uint256 id) internal view returns (uint256 held, address owner) {
        SeatController.Position memory p = SEATS.positionOf(id);
        held = p.unwithdrawnSeats == 0 ? 1 : p.unwithdrawnSeats;
        owner = REGISTRY.houseOf(p.houseId).owner;
    }

    /// @dev Raises each position's high-water mark after every action, so an invariant can see a fall.
    function _sync() internal {
        uint256 count = SEATS.positionCount();
        for (uint256 id = 1; id <= count; id++) {
            uint256 stored = POWER.positionPowerStored(id);
            if (stored > powerHighWater[id]) powerHighWater[id] = stored;
        }
    }

    function _record(bytes32 action, bytes memory reason) internal {
        failures[action] += 1;
        lastFailedAction = action;
        bytes4 selector;
        if (reason.length >= 4) {
            selector =
                bytes4(reason[0]) | (bytes4(reason[1]) >> 8) | (bytes4(reason[2]) >> 16) | (bytes4(reason[3]) >> 24);
        }
        if (!seenBefore[selector]) {
            seenBefore[selector] = true;
            seen.push(selector);
        }
    }
}
