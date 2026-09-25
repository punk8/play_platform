/**
 * The $PLAY round job: every finished Dailypot round of the season is priced, tallied, opened, delivered and
 * confirmed — bounded steps on `PlaySeason` and, for the price, on `PlayPriceAdapter`. None of them needs a key with
 * a role: the adapter holds `PRICE_ROLE`, and every step is open to anyone.
 *
 * The decision is a pure function of a read, like the round operator's: one action, or none with a reason.
 * Each round is its own branch (v1.3 page 13, ISOLATE-01): a round that waits for a lock, a price or a retry is
 * passed over, and the next round that can move does. A price is taken first, as soon as a round has ended, because
 * the pool remembers its window only for so long; a tally that takes a day cannot cost a round its price.
 *
 * The price is never a guess. With the adapter it is the market's mean over the round's own window (v1.3 page 8);
 * a fixed price exists for test networks with no PLAY market and is refused on the main network.
 */

export const DRAW_STATUS = ['open', 'frozen', 'settled', 'unmappable', 'empty'] as const;
export type DrawStatus = (typeof DRAW_STATUS)[number];
export const PLAY_PHASE = ['none', 'tallying', 'open', 'delivering', 'confirmed'] as const;
export type PlayPhase = (typeof PLAY_PHASE)[number];

/** The genesis season covers rounds 1 to 90 (PlaySeason.GENESIS_ROUNDS). */
export const GENESIS_ROUNDS = 90;

export type PlayRoundRead = Readonly<{
  roundId: number;
  draw: DrawStatus;
  phase: PlayPhase;
  tallied: number;
  purchases: number;
  delivered: number;
  wallets: number;
  /** When the round ended: its price window closes here. */
  endsAt: number;
  /** Whether the adapter holds the round's price snapshot; null when rounds are not priced by the adapter. */
  priced: boolean | null;
}>;

/** Where a round's price comes from. `fixed` is for a test network with no PLAY market; the main network refuses it. */
export type PlayPrice = Readonly<{ kind: 'none' } | { kind: 'fixed'; priceScaled: string } | { kind: 'adapter' }>;

export type PlayRead = Readonly<{
  seasonOpen: boolean;
  /** The chain's time, to know which rounds have ended. */
  now: number;
  /** Every ended round of the season from the first unconfirmed one. */
  rounds: readonly PlayRoundRead[];
  price: PlayPrice;
  /** How many purchases or wallets one tally or delivery walks. */
  batch: number;
  /** Steps a contract refused recently, as `roundId:kind`. Each waits its retry, and the other rounds go on. */
  waiting: readonly string[];
}>;

export type PlayAction =
  | Readonly<{ kind: 'record'; roundId: number; why: string }>
  | Readonly<{ kind: 'tally'; roundId: number; max: number; why: string }>
  | Readonly<{ kind: 'confirm-empty'; roundId: number; why: string }>
  | Readonly<{ kind: 'open'; roundId: number; priceScaled: string; why: string }>
  | Readonly<{ kind: 'open-priced'; roundId: number; why: string }>
  | Readonly<{ kind: 'deliver'; roundId: number; max: number; why: string }>
  | Readonly<{ kind: 'confirm'; roundId: number; why: string }>
  | Readonly<{ kind: 'none'; why: string }>;

export class PlayJobError extends Error {}

function check(read: PlayRead): void {
  if (!Number.isSafeInteger(read.batch) || read.batch < 1) throw new PlayJobError('the batch size must be a positive integer');
  if (!Number.isSafeInteger(read.now) || read.now < 0) throw new PlayJobError('the chain time must be a whole number of seconds');
  if (!['none', 'fixed', 'adapter'].includes(read.price.kind)) throw new PlayJobError('the PLAY price must be none, fixed or adapter');
  if (read.price.kind === 'fixed' && !/^[1-9][0-9]*$/.test(read.price.priceScaled)) throw new PlayJobError('a fixed price must be a positive integer');
  if (!Array.isArray(read.waiting) || read.waiting.some(entry => typeof entry !== 'string')) throw new PlayJobError('the waiting steps must be a list of names');
  for (const round of read.rounds) {
    if (!DRAW_STATUS.includes(round.draw) || !PLAY_PHASE.includes(round.phase)) throw new PlayJobError(`round ${round.roundId} has a status this job does not know`);
    if (round.roundId < 1 || round.roundId > GENESIS_ROUNDS) throw new PlayJobError(`round ${round.roundId} is outside the genesis season`);
    if ((round.priced === null) !== (read.price.kind !== 'adapter')) throw new PlayJobError(`round ${round.roundId}: whether it is priced is known exactly when the adapter prices rounds`);
  }
}

const none = (why: string): PlayAction => Object.freeze({ kind: 'none' as const, why });

/** The round's price snapshot is due: it has ended, somebody played it, and the adapter has none yet. */
function needsRecord(round: PlayRoundRead, read: PlayRead): boolean {
  return read.price.kind === 'adapter' && round.priced === false && read.now > round.endsAt && round.purchases > 0
    && (round.phase === 'none' || round.phase === 'tallying');
}

/** The round's own next step after its price, or none with why it waits. */
function nextStep(round: PlayRoundRead, read: PlayRead): PlayAction {
  const id = round.roundId;
  // LOCK-01: the round's purchases are final once it is frozen; before that there is nothing to tally.
  if (round.draw === 'open') return none(`round ${id} is not locked yet`);
  if (round.phase === 'none' || (round.phase === 'tallying' && round.tallied < round.purchases)) {
    return Object.freeze({ kind: 'tally' as const, roundId: id, max: read.batch, why: `round ${id} has ${round.purchases - round.tallied} purchases left to tally` });
  }
  if (round.phase === 'tallying') {
    // DRAW-01: nobody played, so PLAY is confirmed at zero and the cap released; no price is needed or waited for.
    if (round.purchases === 0) return Object.freeze({ kind: 'confirm-empty' as const, roundId: id, why: `nobody played round ${id}: it confirms at zero and releases its cap` });
    if (read.price.kind === 'fixed') {
      return Object.freeze({ kind: 'open' as const, roundId: id, priceScaled: read.price.priceScaled, why: `round ${id} is tallied; its quantity is fixed at the test network's configured price` });
    }
    if (read.price.kind === 'adapter' && round.priced) {
      return Object.freeze({ kind: 'open-priced' as const, roundId: id, why: `round ${id} is tallied; its quantity is fixed at its window's recorded price` });
    }
    return none(read.price.kind === 'none'
      ? `round ${id} is tallied and waits for a PLAY price: none is configured`
      : `round ${id} is tallied and waits for its price snapshot`);
  }
  if (round.phase === 'delivering' && round.delivered < round.wallets) {
    return Object.freeze({ kind: 'deliver' as const, roundId: id, max: read.batch, why: `round ${id} has ${round.wallets - round.delivered} wallets left to pay` });
  }
  if (round.phase === 'delivering') return Object.freeze({ kind: 'confirm' as const, roundId: id, why: `every wallet of round ${id} has been paid` });
  // `open` is a phase the contract declares and never enters (`open()` goes straight to delivering).
  throw new PlayJobError(`round ${id} is in phase ${round.phase}, which the contract never sets`);
}

/** The next single step of the season, or none with the reasons. */
export function decidePlayStep(read: PlayRead): PlayAction {
  check(read);
  if (!read.seasonOpen) return none('the season is not open: the allocation table, B and r wait for their decision');
  const rounds = [...read.rounds].filter(round => round.phase !== 'confirmed').sort((a, b) => a.roundId - b.roundId);
  const waits = new Set(read.waiting);
  const held: string[] = [];
  // A price first, wherever it is due: the pool's memory of a window is what runs out.
  for (const round of rounds) {
    if (!needsRecord(round, read)) continue;
    if (waits.has(`${round.roundId}:record`)) {
      held.push(`round ${round.roundId}'s price was refused and waits its retry`);
      continue;
    }
    return Object.freeze({ kind: 'record' as const, roundId: round.roundId, why: `round ${round.roundId} has ended: its price is taken from its own window` });
  }
  for (const round of rounds) {
    const action = nextStep(round, read);
    if (action.kind === 'none') {
      held.push(action.why);
      continue;
    }
    if (waits.has(`${round.roundId}:${action.kind}`)) {
      held.push(`round ${round.roundId}: ${action.kind} was refused and waits its retry`);
      continue;
    }
    return action;
  }
  if (held.length > 0) return none(held.length > 3 ? `${held.slice(0, 3).join('; ')}; and ${held.length - 3} more` : held.join('; '));
  return none(read.rounds.length === 0 ? 'no round of the season has ended' : 'every ended round of the season is confirmed');
}

export function renderPlayAction(action: PlayAction): string {
  switch (action.kind) {
    case 'record': return `record round ${action.roundId}'s price - ${action.why}`;
    case 'tally': return `tally round ${action.roundId} (up to ${action.max}) - ${action.why}`;
    case 'confirm-empty': return `confirm round ${action.roundId} at zero - ${action.why}`;
    case 'open': return `open round ${action.roundId} at ${action.priceScaled} - ${action.why}`;
    case 'open-priced': return `open round ${action.roundId} at its recorded price - ${action.why}`;
    case 'deliver': return `deliver round ${action.roundId} (up to ${action.max}) - ${action.why}`;
    case 'confirm': return `confirm round ${action.roundId} - ${action.why}`;
    default: return `nothing to do - ${action.why}`;
  }
}
