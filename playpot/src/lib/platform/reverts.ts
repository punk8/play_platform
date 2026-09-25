import { decodeErrorResult, parseAbi, type ContractFunctionRevertedError } from 'viem';

/**
 * The custom errors of every contract the pages send a transaction to (the round contract, the founding sale and its
 * escrow, the seat and House contracts, the PoL and partner distributors, growth governance, bonds and issuance), plus
 * the OpenZeppelin ERC-20 errors. The contracts' call ABIs carry functions only, so without this list viem cannot
 * decode a refusal and every refused simulation reads the same. Taken from the compiled contracts in `x402/out`;
 * test RV01 compares it with them whenever they are present.
 */
export const REVERT_ERRORS = parseAbi([
  'error AccessControlBadConfirmation()', 'error AccessControlUnauthorizedAccount(address,bytes32)',
  'error AlreadyClaimed()', 'error AlreadyClaimed(uint256)', 'error AlreadyClaimed(uint256,uint256,uint256)',
  'error AlreadyRefunded(uint256)', 'error BackingBelowGuard(uint256,uint256)', 'error BeforeCalendar()',
  'error BelowMinimum(uint256,uint256)', 'error BudgetNotHeld(uint256,uint256)',
  'error CapacityExceeded(uint256,uint256)', 'error CommitmentReleased(uint256)', 'error CooldownNotOver(uint256)',
  'error DirectTransfer()', 'error DiscountTooDeep(uint16,uint16)',
  'error ERC20InsufficientAllowance(address,uint256,uint256)',
  'error ERC20InsufficientBalance(address,uint256,uint256)', 'error ERC20InvalidApprover(address)',
  'error ERC20InvalidReceiver(address)', 'error ERC20InvalidSender(address)', 'error ERC20InvalidSpender(address)',
  'error EligibilityRequired()', 'error EnforcedPause()', 'error EpochNotSettled(uint64)',
  'error ExitPending(uint256)', 'error ExpectedPause()', 'error ExpiredAuthorization(uint256)',
  'error GrantCancelled(uint256)', 'error GuardAlreadySet()', 'error GuardNotHigher(uint256,uint256)',
  'error GuardNotSet()', 'error HouseExists(address,uint256)', 'error InsufficientFunding(uint256,uint256)',
  'error InvalidActivation()', 'error InvalidAmount()', 'error InvalidBeacon()', 'error InvalidConfig()',
  'error InvalidCount()', 'error InvalidEligibility()', 'error InvalidManifest()', 'error InvalidMilestones()',
  'error InvalidNonce(uint256)', 'error InvalidProjects()', 'error InvalidProof()', 'error InvalidRound()',
  'error InvalidRoundId(uint256)', 'error InvalidSeatCount()', 'error InvalidShortString()',
  'error InvalidSignature()', 'error InvalidT0()', 'error InvalidTerms()', 'error InvalidTranche()',
  'error IssuingPaused()', 'error LockNotOver(uint256)', 'error MilestoneAlreadyConfirmed(uint256,uint256)',
  'error MissingEvidence()', 'error MonthlyCapExceeded(uint64,uint256,uint256)',
  'error MoreThanCommitted(uint256,uint256)', 'error NoQuote(uint64)', 'error NoSupply()', 'error NoTicketsYet()',
  'error NoWeight(uint256)', 'error NotAccepted(uint256,uint256)', 'error NotAuthorized(address)',
  'error NotAuthorizedToVoid()', 'error NotCommitted(uint256,uint256)', 'error NotController()',
  'error NotDecided(uint256)', 'error NotEligible()', 'error NotFulfilled()', 'error NotFunded(uint256,uint256)',
  'error NotHouseOwner(uint256,address)', 'error NotManager()', 'error NotOpen(uint64,uint64)',
  'error NotRefundable(uint256,uint256)', 'error NotReserved(uint256,uint256)', 'error NotSale()',
  'error NotSpare(uint256,uint256)', 'error NotStarted()', 'error NotSubscriber(uint256,address)',
  'error NotTheSeatLedger(address)', 'error NotVoting(uint256)', 'error NotWinner()', 'error NotYetActive(uint256)',
  'error NothingCommitted()', 'error NothingOwed(uint256)', 'error NothingToBuy()', 'error NothingToCancel(uint256)',
  'error NothingToPay()', 'error NothingToRefund(uint256)', 'error NothingToWithdraw(uint256)',
  'error NothingVested(uint256)', 'error ObservationTooShort(uint64,uint64)',
  'error OverSubjectCap(uint256,uint256)', 'error OverWeight(uint256,uint256)', 'error ProgramClosed(uint64)',
  'error ProgramExpired(uint64)', 'error ProgramNotOpenYet(uint64)', 'error QuoteExpired(uint64)',
  'error ReentrancyGuardReentrantCall()', 'error ReferenceTooLow(uint256,uint256)',
  'error RelatedParty(uint256,uint256)', 'error RootFundsExceeded(uint256)', 'error RootNotClaimable(uint256)',
  'error RoundNotEnded()', 'error RoundNotFrozen()', 'error RoundNotOpen()', 'error RoundNotSettled()',
  'error SafeERC20FailedOperation(address)', 'error SaleNotOver(uint64)', 'error SeatCapExceeded(uint256,uint256)',
  'error SellingPaused()', 'error SoldOut(uint256,uint256)', 'error StringTooLong(string)',
  'error TicketOutOfRange()', 'error TooManySeats(uint256,uint256)', 'error TrancheLocked(uint256)',
  'error TransferFailed()', 'error UnknownAllocation(uint256)', 'error UnknownCommitment(uint256)',
  'error UnknownHouse(uint256)', 'error UnknownMilestone(uint256,uint256)', 'error UnknownPosition(uint256)',
  'error UnknownProgram(uint64)', 'error UnknownProject(uint256,uint256)', 'error UnknownRound(uint256)',
  'error UnknownUse(uint256)', 'error UnsupportedDecimals(uint8)', 'error UnsupportedToken()',
  'error VotingClosed(uint64)', 'error VotingOpen(uint64)', 'error WrongPayment(uint256,uint256)',
  'error WrongState(uint8)', 'error ZeroAddress()',
]);

/**
 * The name of the custom error a refused call reverted with, from the call's own ABI or else from the list above;
 * empty for a plain `Error(string)` or `Panic`, whose text viem already puts in `reason`.
 */
export function revertName(revert: ContractFunctionRevertedError): string {
  const own = revert.data?.errorName;
  if (own) return own === 'Error' || own === 'Panic' ? '' : own;
  if (revert.raw && revert.raw !== '0x') {
    try {
      const decoded = decodeErrorResult({ abi: REVERT_ERRORS, data: revert.raw });
      return decoded.errorName;
    } catch {
      // Not one of the listed errors: the caller names it generically.
    }
  }
  return '';
}
