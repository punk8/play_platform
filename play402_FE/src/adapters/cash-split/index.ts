import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_CASH_SPLIT_INPUT' | 'UNSUPPORTED_RULES_VERSION';
const messages: Record<ErrorCode, string> = {
  INVALID_CASH_SPLIT_INPUT: 'Cash split input is invalid.',
  UNSUPPORTED_RULES_VERSION: 'The supplied rules version is not supported.',
};

export class CashSplitError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'CashSplitError';
  }
}

/** The rule revision these shares come from. A different revision must not reuse this module silently. */
export const RULES_VERSION = 'playpot-v1.3-20260909';

/** Basis points from the rule document. They sum to 10000 by construction, asserted below. */
const JACKPOT_BP = BigInt(6500);
const COMMUNITY_BP = BigInt(1500);
const CHANNEL_BP = BigInt(500);
const PROTOCOL_BP = BigInt(1500);
const TOTAL_BP = BigInt(10000);

const FIELDS = ['participationAtoms', 'sponsorshipAtoms', 'rulesVersion'] as const;

export type CashSplit = Readonly<{
  schemaVersion: 1;
  rulesVersion: typeof RULES_VERSION;
  executionKind: 'simulated-cash-split';
  participationAtoms: string;
  sponsorshipAtoms: string;
  jackpotBaseAtoms: string;
  jackpotTotalAtoms: string;
  communityAtoms: string;
  channelAtoms: string;
  protocolAtoms: string;
}>;

function parse(input: unknown): Readonly<{ participation: bigint; sponsorship: bigint }> {
  let data: Record<string, unknown>;
  try {
    data = record(captureJson(input).value, FIELDS, 'cash split');
    // record rejects extra keys; requiring all own keys stops reads falling through to a prototype.
    if (Reflect.ownKeys(data).length !== FIELDS.length) throw new CashSplitError('INVALID_CASH_SPLIT_INPUT');
  } catch {
    throw new CashSplitError('INVALID_CASH_SPLIT_INPUT');
  }
  // Checked before the amounts so a caller on another revision learns that first.
  if (data.rulesVersion !== RULES_VERSION) throw new CashSplitError('UNSUPPORTED_RULES_VERSION');
  try {
    return { participation: parseAtoms(data.participationAtoms), sponsorship: parseAtoms(data.sponsorshipAtoms) };
  } catch {
    throw new CashSplitError('INVALID_CASH_SPLIT_INPUT');
  }
}

/**
 * Splits one round's confirmed participation into the four approved cash shares.
 *
 * Every share is floored, and the protocol share absorbs the whole rounding remainder, so the four
 * always sum to exactly the participation amount. Sponsorship and seed money are added to the
 * jackpot untouched: they are not split, not charged a share, and carry no tickets or PLAY.
 *
 * This computes shares only. It does not move funds, decide channel attribution, authorise any
 * community spend, or create a refund path; the rule revision provides no refund at all.
 */
export function splitRoundCash(input: unknown): CashSplit {
  if (JACKPOT_BP + COMMUNITY_BP + CHANNEL_BP + PROTOCOL_BP !== TOTAL_BP) {
    throw new CashSplitError('INVALID_CASH_SPLIT_INPUT');
  }
  const { participation, sponsorship } = parse(input);
  const jackpotBase = (participation * JACKPOT_BP) / TOTAL_BP;
  const community = (participation * COMMUNITY_BP) / TOTAL_BP;
  const channel = (participation * CHANNEL_BP) / TOTAL_BP;
  const protocol = participation - jackpotBase - community - channel;
  return Object.freeze({
    schemaVersion: 1 as const,
    rulesVersion: RULES_VERSION,
    executionKind: 'simulated-cash-split' as const,
    participationAtoms: participation.toString(),
    sponsorshipAtoms: sponsorship.toString(),
    jackpotBaseAtoms: jackpotBase.toString(),
    jackpotTotalAtoms: (jackpotBase + sponsorship).toString(),
    communityAtoms: community.toString(),
    channelAtoms: channel.toString(),
    protocolAtoms: protocol.toString(),
  });
}
