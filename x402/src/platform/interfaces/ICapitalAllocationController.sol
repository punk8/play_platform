// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IEpochManager} from "./IEpochManager.sol";

/// @notice The budget ledger as seen by the reward entry points and the reserves that release against it.
interface ICapitalAllocationController {
    /// @dev `App` = dApp Proof of Liquidity, `Stake` = plain staking, `Launch` = Seat launch subsidy (V0.4 p21),
    /// `LaunchApp` = dApp launch subsidy that fills what the single-dApp cap retains (two-token contract, D-K3c).
    enum Bucket {
        App,
        Stake,
        Launch,
        LaunchApp
    }

    enum ReservationStatus {
        None,
        Reserved,
        Released,
        Confirmed
    }

    struct Reservation {
        Bucket bucket;
        ReservationStatus status;
        uint64 epochId;
        uint64 monthId;
        uint256 protocolId;
        uint256 amount;
    }

    function EPOCHS() external view returns (IEpochManager);
    function ledgerVersion() external view returns (uint64);
    function reserve(Bucket bucket, uint256 protocolId, uint256 amount, uint64 epochId, uint64 expectedVersion)
        external
        returns (uint256 id);
    function release(uint256 id, uint64 expectedVersion) external;
    function confirm(uint256 id, uint64 expectedVersion) external;
    function reservationOf(uint256 id) external view returns (Reservation memory);
}
