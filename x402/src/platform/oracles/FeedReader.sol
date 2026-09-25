// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";

/// @title FeedReader: a Chainlink answer, or a refusal that names why there is none.
/// @notice Every price the platform takes from a feed passes through here, so "stale", "non-positive" and "the
/// sequencer is down" mean the same thing everywhere and each is a revert rather than a number.
library FeedReader {
    error FeedAnswerInvalid(address feed, int256 answer);
    error FeedStale(address feed, uint256 updatedAt, uint256 maxAge);
    error SequencerDown(address feed);
    error SequencerRecovering(address feed, uint256 upSince, uint256 grace);

    /// @notice The feed's latest answer at 1e18, and when it was written.
    /// @dev An update stamped a little ahead of this block (a clock skew between the feed's writer and the chain) is
    /// read as written now rather than refused: it is as fresh as an answer can be.
    function read(IChainlinkFeed feed, uint8 decimals, uint256 maxAge)
        internal
        view
        returns (uint256 value, uint64 updatedAt)
    {
        (, int256 answer,, uint256 at,) = feed.latestRoundData();
        if (answer <= 0) revert FeedAnswerInvalid(address(feed), answer);
        if (at > block.timestamp) at = block.timestamp;
        if (at == 0 || block.timestamp - at > maxAge) revert FeedStale(address(feed), at, maxAge);
        value = decimals <= 18 ? uint256(answer) * 10 ** (18 - decimals) : uint256(answer) / 10 ** (decimals - 18);
        updatedAt = uint64(at);
    }

    /// @notice Refuses while the chain's sequencer is reported down, or back up for less than `grace`.
    /// @dev No feed, no check. Chainlink's feed list for Robinhood Chain mainnet (read 2026-09-23) has no sequencer
    /// uptime feed, so on that chain the heartbeat bound in `read` carries this alone (checklist item C2).
    function requireSequencerUp(IChainlinkFeed sequencer, uint256 grace) internal view {
        if (address(sequencer) == address(0)) return;
        (, int256 status, uint256 startedAt,,) = sequencer.latestRoundData();
        if (status != 0) revert SequencerDown(address(sequencer));
        if (startedAt == 0 || startedAt > block.timestamp || block.timestamp - startedAt <= grace) {
            revert SequencerRecovering(address(sequencer), startedAt, grace);
        }
    }
}
