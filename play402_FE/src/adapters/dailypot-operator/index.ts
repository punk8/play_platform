/**
 * The round operator: what a Dailypot round needs next, and one step toward it.
 *
 * Delivering the beacon is somebody else's step and has its own bounded handler, behind its own isolation
 * boundary; this file does not name it, import it or know it exists. What is here is the other three —
 * freeze, settle and the money movements — and the decision that picks between them.
 *
 * The decision is a **pure function of a read of the chain**. It returns exactly one action or `none` with a
 * named reason. It never loops, never batches and never decides two things: a runner that tries to finish
 * everything in one invocation fails in the middle and leaves a state nobody wrote down, while a runner that
 * does one thing either did it or did not.
 */

/** The statuses `DailypotRounds` uses, in its own order. */
export const ROUND_STATUS = ['open', 'frozen', 'settled', 'unmappable', 'empty'] as const;
export type RoundStatus = (typeof ROUND_STATUS)[number];

/** The buckets `payShare` takes, in the contract's own order. */
export const BUCKETS = ['community', 'channel', 'protocol'] as const;
export type Bucket = (typeof BUCKETS)[number];

export type RoundRead = Readonly<{
  roundId: number;
  status: RoundStatus;
  /** When the round's buying window closes, in chain seconds. */
  endsAt: number;
  /** Whether the beacon this round is bound to has been delivered. Only meaningful while `frozen`. */
  beaconFulfilled: boolean;
}>;

export type OperatorRead = Readonly<{
  /** The chain's own time, not the machine's. */
  chainTime: number;
  /** Every round the operator is responsible for, in any order. */
  rounds: readonly RoundRead[];
  /** What each bucket has accrued and not yet been paid, in atoms. */
  payable: Readonly<Record<Bucket, string>>;
  /** What the revenue receiver holds and the collector could sweep, in atoms. */
  sweepable: string;
  protocolId: number;
  asset: string;
}>;

export type OperatorAction =
  | Readonly<{ kind: 'settle'; roundId: number; why: string }>
  | Readonly<{ kind: 'freeze'; roundId: number; why: string }>
  | Readonly<{ kind: 'payShare'; bucket: Bucket; amount: string; why: string }>
  | Readonly<{ kind: 'sweep'; protocolId: number; asset: string; amount: string; why: string }>
  | Readonly<{ kind: 'none'; why: string }>;

export class OperatorError extends Error {
  constructor(public readonly code: 'INVALID_READ' | 'UNKNOWN_STATUS', public readonly detail: string) {
    super(`The operator refuses to act: ${detail}`);
    this.name = 'OperatorError';
  }
}

function checkRead(read: OperatorRead): void {
  if (typeof read !== 'object' || read === null) throw new OperatorError('INVALID_READ', 'the read is not an object');
  if (!Number.isSafeInteger(read.chainTime) || read.chainTime <= 0) {
    throw new OperatorError('INVALID_READ', 'the chain time is not a positive whole number of seconds');
  }
  if (!Array.isArray(read.rounds)) throw new OperatorError('INVALID_READ', 'rounds is not a list');
  for (const round of read.rounds) {
    if (!Number.isSafeInteger(round.roundId) || round.roundId <= 0) {
      throw new OperatorError('INVALID_READ', `round id ${String(round.roundId)} is not a positive whole number`);
    }
    if (!Number.isSafeInteger(round.endsAt) || round.endsAt <= 0) {
      throw new OperatorError('INVALID_READ', `round ${round.roundId} has no end time`);
    }
    // A status this does not recognise stops the runner with the status named, rather than being treated as
    // one of the ones it does know.
    if (!ROUND_STATUS.includes(round.status)) {
      throw new OperatorError('UNKNOWN_STATUS', `round ${round.roundId} is "${String(round.status)}"`);
    }
  }
  for (const bucket of BUCKETS) {
    const value = read.payable?.[bucket];
    if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
      throw new OperatorError('INVALID_READ', `the ${bucket} bucket's payable amount is not an atom count`);
    }
  }
  if (typeof read.sweepable !== 'string' || !/^[0-9]+$/.test(read.sweepable)) {
    throw new OperatorError('INVALID_READ', 'the sweepable amount is not an atom count');
  }
}

const oldest = (rounds: readonly RoundRead[]) => [...rounds].sort((a, b) => a.roundId - b.roundId);

/**
 * What to do next. Exactly one action, or `none` with a reason.
 *
 * The order is deliberate. `settle` first, because a frozen, fulfilled round has a winner who does not know
 * it yet and nothing else in the cycle has somebody waiting on it. `freeze` second, because a late freeze
 * eats the randomness margin the next draw depends on. The money movements last, because moving value
 * between the protocol's own accounts is not time-critical and a delay costs nobody anything.
 *
 * Oldest first within each kind: a backlog worked newest-first never clears its tail.
 */
export function decideNextAction(read: OperatorRead): OperatorAction {
  checkRead(read);
  const rounds = oldest(read.rounds);

  for (const round of rounds) {
    if (round.status !== 'frozen') continue;
    // Not a `settle` that is going to revert. Sending a transaction already worked out to fail is a bill.
    if (round.beaconFulfilled) {
      return Object.freeze({ kind: 'settle' as const, roundId: round.roundId, why: 'the beacon has arrived and the round has a winner nobody has been told about' });
    }
  }

  for (const round of rounds) {
    if (round.status === 'open' && read.chainTime >= round.endsAt) {
      return Object.freeze({ kind: 'freeze' as const, roundId: round.roundId, why: 'the buying window has closed and the randomness has not been bound yet' });
    }
  }

  for (const bucket of BUCKETS) {
    if (read.payable[bucket] !== '0') {
      return Object.freeze({ kind: 'payShare' as const, bucket, amount: read.payable[bucket], why: `the ${bucket} bucket has an unpaid share` });
    }
  }

  if (read.sweepable !== '0') {
    return Object.freeze({ kind: 'sweep' as const, protocolId: read.protocolId, asset: read.asset, amount: read.sweepable, why: 'the receiver is holding revenue that has not been recorded against an epoch' });
  }

  return Object.freeze({ kind: 'none' as const, why: reasonForNothing(read, rounds) });
}

/** Why there is nothing to do. A runner that says "idle" and nothing else is a runner nobody can debug. */
function reasonForNothing(read: OperatorRead, rounds: readonly RoundRead[]): string {
  const waiting = rounds.filter(r => r.status === 'frozen' && !r.beaconFulfilled).map(r => r.roundId);
  if (waiting.length > 0) return `waiting for the beacon of round ${waiting.join(', ')}`;
  const open = rounds.filter(r => r.status === 'open' && read.chainTime < r.endsAt);
  if (open.length > 0) {
    const next = open.reduce((a, b) => (a.endsAt <= b.endsAt ? a : b));
    return `round ${next.roundId} is still open for ${next.endsAt - read.chainTime}s`;
  }
  return 'every round is finished and there is nothing left to pay or sweep';
}

/** The four selectors this runner may sign, and nothing else. */
export const OPERATOR_ABI = Object.freeze([
  'function freeze(uint256 roundId)',
  'function settle(uint256 roundId)',
  'function payShare(uint8 bucket)',
  'function sweep(uint256 protocolId, address asset) returns (uint256, uint64)',
] as const);

/** A one-line record of what a step did, for a log a person reads at 3am. */
export function renderAction(action: OperatorAction): string {
  switch (action.kind) {
    case 'settle': return `settle round ${action.roundId} - ${action.why}`;
    case 'freeze': return `freeze round ${action.roundId} - ${action.why}`;
    case 'payShare': return `pay the ${action.bucket} share of ${action.amount} - ${action.why}`;
    case 'sweep': return `sweep ${action.amount} for protocol ${action.protocolId} - ${action.why}`;
    default: return `nothing to do - ${action.why}`;
  }
}
