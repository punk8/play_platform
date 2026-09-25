import { sha256Hex } from '../../modules/foundation/digest';
import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';
import {
  dueAtSeconds, readBinding, runFulfilmentStep,
  type BeaconTransport, type ChainBinding, type FulfilmentSubmitter, type StepRun,
} from '../drand-fulfilment-step';

type ErrorCode = 'INVALID_CONFIG' | 'INVALID_INPUT';
const messages: Record<ErrorCode, string> = {
  INVALID_CONFIG: 'Beacon tick configuration is invalid.',
  INVALID_INPUT: 'Beacon tick input is invalid.',
};

export class DrandCronHandlerError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'DrandCronHandlerError';
  }
}

/** Bound, unfulfilled rounds as read from the chain or the subgraph by the caller. */
export type PendingReader = () => unknown;
export type TickDependencies = Readonly<{ secret: string; listPending: PendingReader; transport: BeaconTransport; submit: FulfilmentSubmitter }>;
export type TickOutcome = Readonly<
  | { ok: false; status: 'unauthorized' | 'invalid-pending' | 'pending-failed' }
  | { ok: true; status: 'idle'; pending: number }
  | { ok: true; status: 'stepped'; roundKey: string; step: StepRun }
>;

const INPUT_FIELDS = ['authorization', 'nowSeconds'] as const;
const DEPENDENCY_FIELDS = ['secret', 'listPending', 'transport', 'submit'] as const;
/** Printable ASCII without spaces, long enough that guessing is not a strategy. */
const SECRET = /^[\x21-\x7e]{32,256}$/;
const BEARER = 'Bearer ';
const MAX_PRESENTED_LENGTH = 512;
const MAX_PENDING = 100;

function fail(code: ErrorCode): never {
  throw new DrandCronHandlerError(code);
}

function outcome<T extends TickOutcome>(value: T): T {
  return Object.freeze(value);
}

function readDependencies(value: unknown): TickDependencies {
  let data: Record<string, unknown>;
  try {
    data = record(value, DEPENDENCY_FIELDS, 'beacon tick dependencies');
  } catch {
    return fail('INVALID_CONFIG');
  }
  if (Reflect.ownKeys(data).length !== DEPENDENCY_FIELDS.length) fail('INVALID_CONFIG');
  const secret = data.secret;
  if (typeof secret !== 'string' || !SECRET.test(secret)) fail('INVALID_CONFIG');
  if (typeof data.listPending !== 'function' || typeof data.transport !== 'function' || typeof data.submit !== 'function') fail('INVALID_CONFIG');
  return {
    secret: secret as string, listPending: data.listPending as PendingReader,
    transport: data.transport as BeaconTransport, submit: data.submit as FulfilmentSubmitter,
  };
}

/** The presented header, read without validating anything else about the input. */
function presented(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, 'authorization');
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/** Whole-header comparison through digests, so neither the secret nor its length shapes the comparison. */
function authorized(value: unknown, secret: string): boolean {
  if (typeof value !== 'string' || value.length > MAX_PRESENTED_LENGTH) return false;
  return sha256Hex(Buffer.from(value, 'utf8')) === sha256Hex(Buffer.from(`${BEARER}${secret}`, 'utf8'));
}

function readNow(input: unknown): bigint {
  try {
    const data = record(input, INPUT_FIELDS, 'beacon tick');
    if (Reflect.ownKeys(data).length !== INPUT_FIELDS.length) fail('INVALID_INPUT');
    return parseAtoms(data.nowSeconds);
  } catch {
    return fail('INVALID_INPUT');
  }
}

function readPending(value: unknown): readonly ChainBinding[] | null {
  if (!Array.isArray(value) || value.length > MAX_PENDING) return null;
  try {
    return Object.freeze(Array.from(value, (item) => readBinding(item)));
  } catch {
    return null;
  }
}

/**
 * One tick of the beacon job: authenticate, read what is pending once, and run a single fulfilment
 * step on the first bound round that is due. Everything else waits for the next tick, which the
 * platform's job runner decides; nothing here remembers, loops over more than one round, or waits.
 */
export async function handleBeaconCron(input: unknown, dependencies: unknown): Promise<TickOutcome> {
  const { secret, listPending, transport, submit } = readDependencies(dependencies);
  // Authorization comes first: an unauthorized caller learns nothing, not even that its input is malformed.
  if (!authorized(presented(input), secret)) return outcome({ ok: false, status: 'unauthorized' });
  const now = readNow(input);

  let listed: unknown;
  try {
    listed = await listPending();
  } catch {
    return outcome({ ok: false, status: 'pending-failed' });
  }
  const pending = readPending(listed);
  if (pending === null) return outcome({ ok: false, status: 'invalid-pending' });

  for (const binding of pending) {
    if (binding.fulfilled || now < BigInt(dueAtSeconds(binding.targetRound))) continue;
    const step = await runFulfilmentStep({ binding, nowSeconds: now.toString() }, { transport, submit });
    return outcome({ ok: true, status: 'stepped', roundKey: binding.roundKey, step });
  }
  return outcome({ ok: true, status: 'idle', pending: pending.length });
}
