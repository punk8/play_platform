'use client';

import { useCallback, useState } from 'react';
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, type Abi, type Address, type Hex } from 'viem';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { revertName } from '@/lib/platform/reverts';

/**
 * One shape for every platform write: check it against the chain first, ask the wallet, wait for the receipt,
 * and say in one status line exactly what happened. Nothing is sent that the simulation refused, and a
 * transaction that reverts after mining is reported as such rather than as a success.
 */
export type ActionStatus = Readonly<{ text: string; error?: boolean; hash?: Hex; busy?: boolean }>;

/** Contract errors worth a sentence; anything else is named as the contract named it. */
export const PLATFORM_REVERTS: Readonly<Record<string, string>> = Object.freeze({
  NotOpen: 'The sale is not open at this moment.',
  WrongState: 'The sale is not in a state where this is possible.',
  WrongPayment: 'The amount sent does not match the price of those seats.',
  EligibilityRequired: 'No eligibility list has been published, so nobody can subscribe yet.',
  NotEligible: 'This wallet is not in the published eligibility list, or the proof does not match it.',
  OverSubjectCap: 'That would take this wallet past the seats it may buy.',
  SoldOut: 'There are not that many seats left.',
  AlreadyClaimed: 'This allocation has already been claimed.',
  AlreadyRefunded: 'This allocation has already been refunded.',
  NotSubscriber: 'Only the wallet that subscribed can do this.',
  InvalidSeatCount: 'Choose a whole number of seats, at least one.',
  NotYetActive: 'This batch cannot be opened before its activation time.',
  LockNotOver: 'The minimum lock has not passed yet.',
  CooldownNotOver: 'The exit cooldown has not passed yet.',
  ExitPending: 'An exit is already pending for this batch.',
  TooManySeats: 'That is more seats than this batch holds.',
  NotHouseOwner: 'Only the House that owns this batch can do this.',
  NothingToWithdraw: 'There is nothing to withdraw for this batch.',
  SeatCapExceeded: 'That would take the seats past the cap.',
  BelowMinimum: 'The bond would fill for less than the minimum shown; the price moved. Nothing was bought.',
  ProgramClosed: 'This bond program is closed.',
  ProgramNotOpenYet: 'This bond program has not opened yet.',
  ProgramExpired: 'This bond program has ended.',
  NoQuote: 'No quote is published for this program, so nothing can be bought at it.',
  QuoteExpired: 'The quote has expired; wait for a new one.',
  CapacityExceeded: 'That is more than the program has left.',
  MonthlyCapExceeded: 'This month’s issuance allowance is spent.',
  BackingBelowGuard: 'This purchase would take the backing behind each token below the guard, so it is refused.',
  SellingPaused: 'Selling is paused.',
  IssuingPaused: 'New issuance is paused.',
  NothingVested: 'Nothing has vested yet for this position.',
});

export function explainRevert(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk(candidate => candidate instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revertName(revert);
      return PLATFORM_REVERTS[name] ?? `The contract refused this: ${name || revert.reason || 'no reason given'}.`;
    }
    if (error.walk(candidate => candidate instanceof UserRejectedRequestError)) {
      return 'The transaction was declined in your wallet. Nothing was sent.';
    }
    return `It could not be sent: ${error.shortMessage}`;
  }
  // wagmi's own errors (a wallet that disconnected, a chain switch refused) are not viem errors; their one-line
  // shortMessage is the readable part, without the docs link and version lines of the full message.
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage;
  if (typeof short === 'string' && short) return `It could not be sent: ${short}`;
  return error instanceof Error ? error.message : 'It could not be sent. Check your connection and try again.';
}

export type SendOptions = Readonly<{
  address: string;
  abi: Abi | readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
  /** What the status line says while each step runs, and when it is done. */
  checking?: string;
  confirm?: string;
  done: string;
}>;

/** The wallet-write hook the platform pages share: simulate, send, wait, report, and let the caller reload. */
export function useWalletAction(chainId: number, onDone?: () => void) {
  const { address, chainId: walletChain } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const client = usePublicClient({ chainId: chainId || undefined });
  const { writeContractAsync } = useWriteContract();
  const [status, setStatus] = useState<ActionStatus>({ text: '' });
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const send = useCallback(async (key: string, options: SendOptions) => {
    if (!address || !client) {
      setStatus({ text: 'Connect a wallet first.', error: true });
      return false;
    }
    setBusyKey(key);
    setStatus({ text: options.checking ?? 'Checking it against the chain…', busy: true });
    try {
      if (walletChain !== chainId) {
        setStatus({ text: 'Switching your wallet to the platform chain…', busy: true });
        await switchChainAsync({ chainId });
      }
      const { request } = await client.simulateContract({
        address: options.address as Address,
        abi: options.abi as Abi,
        functionName: options.functionName,
        args: options.args,
        account: address,
        ...(options.value !== undefined ? { value: options.value } : {}),
      });
      setStatus({ text: options.confirm ?? 'Confirm it in your wallet.', busy: true });
      const hash = await writeContractAsync(request);
      setStatus({ text: 'Sent. Waiting for the receipt…', hash, busy: true });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        setStatus({ text: 'The transaction was mined but reverted. Nothing changed.', error: true, hash });
        return false;
      }
      setStatus({ text: options.done, hash });
      onDone?.();
      return true;
    } catch (error) {
      setStatus({ text: explainRevert(error), error: true });
      return false;
    } finally {
      setBusyKey(null);
    }
  }, [address, chainId, client, onDone, switchChainAsync, walletChain, writeContractAsync]);

  return { status, setStatus, busyKey, send, address } as const;
}
