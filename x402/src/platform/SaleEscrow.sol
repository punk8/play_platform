// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title SaleEscrow: custody of the ETH of the founding sale.
/// @notice Every wei that arrives is, at every moment, either waiting to be refunded, accepted by a settlement,
/// or already refunded: `accepted + refundable + refunded == received` holds after every call. While the sale is
/// open everything is refundable — if the sale failed at that moment, all of it would go back.
/// @dev The sale contract is the only caller. There is no sweep, no rescue and no emergency withdrawal, for
/// anybody, and money accepted by a settlement can never be paid as a refund or the other way round
/// (P3-GENESIS-SALE-CONTRACT section 4). A plain transfer is refused: the escrow holds nothing it cannot account for.
contract SaleEscrow {
    error NotSale();
    error ZeroAddress();
    error NotAccepted(uint256 requested, uint256 available);
    error NotRefundable(uint256 requested, uint256 available);
    error TransferFailed();
    error DirectTransfer();

    event Subscribed(address indexed from, uint256 amount, uint256 received);
    event Accepted(uint256 amount);
    event UsePaid(address indexed to, uint256 amount);
    event RefundPaid(address indexed to, uint256 amount);

    address public immutable SALE;

    /// @notice Every wei ever taken in.
    uint256 public received;
    /// @notice What a settlement accepted and has not yet paid out to a use.
    uint256 public acceptedUnpaid;
    /// @notice What a settlement accepted, whether or not it has been paid out.
    uint256 public accepted;
    /// @notice What would go back to subscribers if they asked right now.
    uint256 public refundable;
    /// @notice What has already gone back.
    uint256 public refunded;

    constructor(address sale) {
        if (sale == address(0)) revert ZeroAddress();
        SALE = sale;
    }

    modifier onlySale() {
        if (msg.sender != SALE) revert NotSale();
        _;
    }

    /// @notice Takes a subscription's ETH. Refundable from this moment until a settlement accepts it.
    function deposit(address from) external payable onlySale {
        received += msg.value;
        refundable += msg.value;
        emit Subscribed(from, msg.value, received);
    }

    /// @notice A successful settlement: what was refundable becomes accepted, and can now only leave by use.
    function accept() external onlySale returns (uint256 amount) {
        amount = refundable;
        refundable = 0;
        accepted += amount;
        acceptedUnpaid += amount;
        emit Accepted(amount);
    }

    /// @notice Pays a use of a settled sale. Only out of what a settlement accepted.
    function payUse(address to, uint256 amount) external onlySale {
        if (amount > acceptedUnpaid) revert NotAccepted(amount, acceptedUnpaid);
        acceptedUnpaid -= amount;
        _send(to, amount);
        emit UsePaid(to, amount);
    }

    /// @notice Pays a subscriber back. Only out of what is refundable; a failed delivery reverts the whole call,
    /// so the money stays owed rather than vanishing.
    function payRefund(address to, uint256 amount) external onlySale {
        if (amount > refundable) revert NotRefundable(amount, refundable);
        refundable -= amount;
        refunded += amount;
        _send(to, amount);
        emit RefundPaid(to, amount);
    }

    /// @dev A transfer that is not a subscription is refused: the escrow's books would no longer describe it.
    receive() external payable {
        revert DirectTransfer();
    }

    function _send(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
