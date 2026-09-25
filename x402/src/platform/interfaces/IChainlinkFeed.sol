// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of a Chainlink data feed proxy the platform reads. Declared here rather than imported; the
/// proxy addresses on Robinhood Chain are Chainlink's to publish (PLATFORM-CHAIN-CHECKLIST.md section 4) and are
/// passed in at deployment, never written into code.
interface IChainlinkFeed {
    function decimals() external view returns (uint8);

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);

    /// @notice An earlier answer, by round id. A proxy's id carries its phase in the top bits and the aggregator's
    /// round in the low 64, so stepping back one is the previous answer of the same aggregator.
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
