import { captureJson } from '../mock/values';
import { parseAtoms, parseTicketCount } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_MAPPING_INPUT' | 'RANDOM_WIDTH_BELOW_TICKET_COUNT';
const messages: Record<ErrorCode, string> = {
  INVALID_MAPPING_INPUT: 'Random ticket mapping input is invalid.',
  RANDOM_WIDTH_BELOW_TICKET_COUNT: 'The declared random width cannot cover every ticket.',
};

export class RandomTicketMapperError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'RandomTicketMapperError';
  }
}

/** Representation bound against oversized arithmetic, not a provider or business choice. */
const MAX_RANDOM_WIDTH_BITS = 4096;
const FIELDS = ['randomWidthBits', 'randomValue', 'totalTickets'] as const;

type Mapping = Readonly<{
  schemaVersion: 1;
  executionKind: 'simulated-random-ticket-mapping';
  algorithm: 'rejection-sampling-v1';
  assurance: 'supplied-random-value-only';
  randomWidthBits: number;
  randomValue: string;
  totalTickets: string;
  acceptanceLimit: string;
}>;
export type RandomTicketMapping =
  | (Mapping & Readonly<{ outcome: 'mapped'; ticketNumber: string }>)
  | (Mapping & Readonly<{ outcome: 'unmappable'; ticketNumber: null }>);

type Parsed = Readonly<{ width: number; value: bigint; total: bigint }>;

/** Any structural, format or domain failure collapses to one fixed error without inspecting the cause. */
function parse(input: unknown): Parsed {
  try {
    const data = record(captureJson(input).value, FIELDS, 'random ticket mapping');
    // record rejects extra keys; requiring all three own keys stops reads falling through to a prototype.
    if (Reflect.ownKeys(data).length !== FIELDS.length) throw new RandomTicketMapperError('INVALID_MAPPING_INPUT');
    const width = data.randomWidthBits;
    if (typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > MAX_RANDOM_WIDTH_BITS) {
      throw new RandomTicketMapperError('INVALID_MAPPING_INPUT');
    }
    const value = parseAtoms(data.randomValue);
    const total = parseTicketCount(data.totalTickets);
    if (value >= BigInt(1) << BigInt(width)) throw new RandomTicketMapperError('INVALID_MAPPING_INPUT');
    return { width, value, total };
  } catch {
    throw new RandomTicketMapperError('INVALID_MAPPING_INPUT');
  }
}

/**
 * Maps one supplied random value to a ticket with rejection sampling: values below the largest
 * multiple of the ticket total are accepted, so every ticket has exactly equal acceptance. A value
 * in the remainder zone is reported as unmappable; this function never draws, expands or retries.
 */
export function mapRandomToTicket(input: unknown): RandomTicketMapping {
  const { width, value, total } = parse(input);
  const space = BigInt(1) << BigInt(width);
  if (total > space) throw new RandomTicketMapperError('RANDOM_WIDTH_BELOW_TICKET_COUNT');
  const acceptanceLimit = space - (space % total);
  const mapping: Mapping = {
    schemaVersion: 1,
    executionKind: 'simulated-random-ticket-mapping',
    algorithm: 'rejection-sampling-v1',
    assurance: 'supplied-random-value-only',
    randomWidthBits: width,
    randomValue: value.toString(),
    totalTickets: total.toString(),
    acceptanceLimit: acceptanceLimit.toString(),
  };
  if (value < acceptanceLimit) {
    return Object.freeze({ ...mapping, outcome: 'mapped', ticketNumber: (value % total + BigInt(1)).toString() });
  }
  return Object.freeze({ ...mapping, outcome: 'unmappable', ticketNumber: null });
}
