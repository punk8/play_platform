import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_CONFIG' | 'INVALID_ROUND' | 'ALL_RELAYS_FAILED';
const messages: Record<ErrorCode, string> = {
  INVALID_CONFIG: 'Relay transport configuration is invalid.',
  INVALID_ROUND: 'The beacon round must be a canonical positive decimal string.',
  ALL_RELAYS_FAILED: 'No configured relay answered with a beacon.',
};

export class DrandRelayTransportError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'DrandRelayTransportError';
  }
}

/** League of Entropy relays serving the v2 HTTP API. Deployment picks a subset; nothing else is ever asked. */
export const KNOWN_RELAY_HOSTS: readonly string[] = Object.freeze(['api.drand.sh', 'api2.drand.sh', 'api3.drand.sh', 'drand.cloudflare.com']);
/** The evmnet beacon; equal to the planner's BEACON_ID, which the isolation test checks instead of importing it here. */
const BEACON_PATH = 'evmnet';
const CONFIG_FIELDS = ['relays', 'timeoutMs', 'fetchImpl'] as const;
const MAX_RELAYS = 4;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 30000;
/** A beacon document is a few hundred bytes; anything larger is not a relay answering the question. */
const MAX_BODY_BYTES = 4096;
const NO_ANSWER = Symbol('no answer');

type RequestOptions = Readonly<{ method: 'GET'; headers: Readonly<{ accept: 'application/json' }>; redirect: 'error'; signal: AbortSignal }>;
type Answer = Readonly<{ ok: boolean; body: ReadableStream<Uint8Array> | null }>;
/** The shape of the global fetch this module is given; it is injected, never picked up ambiently. */
export type FetchLike = (url: string, init: RequestOptions) => Promise<Answer> | Answer;
export type RelayTransport = (targetRound: unknown) => Promise<unknown>;

function fail(code: ErrorCode): never {
  throw new DrandRelayTransportError(code);
}

/** Reads at most `limit` bytes; a longer body is abandoned rather than buffered. */
async function readBounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<string | typeof NO_ANSWER> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return NO_ANSWER;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One attempt at one relay. Every failure collapses to "no answer"; nothing about it is inspected or kept. */
async function ask(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<unknown> {
  try {
    const answer = await fetchImpl(url, {
      method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    if (!answer.ok || answer.body === null) return NO_ANSWER;
    const text = await readBounded(answer.body, MAX_BODY_BYTES);
    if (text === NO_ANSWER) return NO_ANSWER;
    return JSON.parse(text);
  } catch {
    return NO_ANSWER;
  }
}

/**
 * Builds a transport for the bounded tasks: the relays are asked in order for the exact round and the
 * first parsed answer is returned untouched, so that the scene or the step validates it. Relays are not
 * trusted; the on-chain verification is the authority. The allowlist protects liveness only.
 */
export function createRelayTransport(config: unknown): RelayTransport {
  let data: Record<string, unknown>;
  try {
    data = record(config, CONFIG_FIELDS, 'relay transport');
  } catch {
    return fail('INVALID_CONFIG');
  }
  if (Reflect.ownKeys(data).length !== CONFIG_FIELDS.length) fail('INVALID_CONFIG');
  const relays = data.relays;
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > MAX_RELAYS) fail('INVALID_CONFIG');
  const origins: string[] = [];
  for (const relay of relays as readonly unknown[]) {
    if (typeof relay !== 'string' || !KNOWN_RELAY_HOSTS.some((host) => relay === `https://${host}`) || origins.includes(relay)) {
      fail('INVALID_CONFIG');
    }
    origins.push(relay as string);
  }
  const timeoutMs = data.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    fail('INVALID_CONFIG');
  }
  const fetchImpl = data.fetchImpl;
  if (typeof fetchImpl !== 'function') fail('INVALID_CONFIG');
  // Own copies: later changes to the caller's configuration object do not reach the transport.
  const chosen = Object.freeze([...origins]);
  const budget = timeoutMs as number;
  const attempt = fetchImpl as FetchLike;

  return async (targetRound: unknown): Promise<unknown> => {
    let round: bigint;
    try {
      round = parseAtoms(targetRound);
    } catch {
      return fail('INVALID_ROUND');
    }
    if (round < BigInt(1)) fail('INVALID_ROUND');
    for (const origin of chosen) {
      const answer = await ask(attempt, `${origin}/v2/beacons/${BEACON_PATH}/rounds/${round.toString()}`, budget);
      if (answer !== NO_ANSWER) return answer;
    }
    return fail('ALL_RELAYS_FAILED');
  };
}
