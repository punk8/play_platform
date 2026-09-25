// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev A Chainlink feed proxy a test can set: answer, update time and, for an uptime feed, the time the current
/// status started. Test-only.
contract MockChainlinkFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;
    uint256 public startedAt;
    uint80 public roundId = 1;
    /// @dev A proxy whose aggregator is gone: every read reverts.
    bool public reverting;

    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    /// @dev Every answer ever set, by round id, for `getRoundData`.
    mapping(uint80 => Round) internal _rounds;

    constructor(uint8 decimals_, int256 answer_) {
        decimals = decimals_;
        answer = answer_;
        updatedAt = block.timestamp;
        startedAt = block.timestamp;
        _rounds[1] = Round(answer_, block.timestamp);
    }

    function set(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
        roundId++;
        _rounds[roundId] = Round(answer_, updatedAt_);
    }

    /// @dev Moves the latest round id, as a new phase of the proxy would: the ids before it are another aggregator's.
    function setRoundId(uint80 id) external {
        roundId = id;
        _rounds[id] = Round(answer, updatedAt);
    }

    function setStartedAt(uint256 startedAt_) external {
        startedAt = startedAt_;
    }

    function setReverting(bool value) external {
        reverting = value;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverting, "feed down");
        return (roundId, answer, startedAt, updatedAt, roundId);
    }

    /// @dev Seeds an answer under any round id, including one a real proxy would never serve.
    function setRoundData(uint80 id, int256 answer_, uint256 updatedAt_) external {
        _rounds[id] = Round(answer_, updatedAt_);
    }

    function getRoundData(uint80 id) external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverting, "feed down");
        Round memory r = _rounds[id];
        require(r.updatedAt != 0, "no data present");
        return (id, r.answer, r.updatedAt, r.updatedAt, id);
    }
}
