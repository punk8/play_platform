// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IEpochManager} from "./interfaces/IEpochManager.sol";

/// @title EpochManager: the fixed epoch calendar of the Playpot platform.
/// @notice Epoch ids start at 1 at `T0` and are 0 before it; each epoch is `EPOCH_LENGTH` seconds and a season
/// is `SEASON_EPOCHS` epochs. Windows are half-open: `[epochStart, epochEnd)`. No state, no admin.
contract EpochManager is IEpochManager {
    error InvalidConfig();
    error InvalidEpoch();

    uint256 public immutable T0;
    uint256 public immutable EPOCH_LENGTH;
    uint256 public immutable SEASON_EPOCHS;

    constructor(uint256 t0, uint256 epochLength, uint256 seasonEpochs) {
        if (t0 == 0 || epochLength == 0 || seasonEpochs == 0) revert InvalidConfig();
        T0 = t0;
        EPOCH_LENGTH = epochLength;
        SEASON_EPOCHS = seasonEpochs;
    }

    function epochAt(uint256 timestamp) public view returns (uint64) {
        if (timestamp < T0) return 0;
        return uint64((timestamp - T0) / EPOCH_LENGTH + 1);
    }

    function currentEpoch() external view returns (uint64) {
        return epochAt(block.timestamp);
    }

    function epochStart(uint64 epochId) public view returns (uint256) {
        if (epochId == 0) revert InvalidEpoch();
        return T0 + (uint256(epochId) - 1) * EPOCH_LENGTH;
    }

    function epochEnd(uint64 epochId) public view returns (uint256) {
        if (epochId == 0) revert InvalidEpoch();
        return T0 + uint256(epochId) * EPOCH_LENGTH;
    }

    function seasonOf(uint64 epochId) external view returns (uint64) {
        if (epochId == 0) revert InvalidEpoch();
        return uint64((uint256(epochId) - 1) / SEASON_EPOCHS + 1);
    }
}
