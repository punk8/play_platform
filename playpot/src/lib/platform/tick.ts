import { createHash } from 'node:crypto';

/**
 * One tick of the platform indexer job, framework-free: authenticate the caller, then run exactly one step.
 * The route hands in the header; the platform's job runner decides when ticks happen (SA-D02: trigger,
 * budget and idempotency live in the step and the cursor, not here).
 */
export type TickOutcome = Readonly<
  | { ok: false; status: 'unauthorized' | 'step-failed' }
  | { ok: false; status: 'step-reported-failure'; step: unknown }
  | { ok: true; status: 'stepped'; step: unknown }
>;

const SECRET = /^[\x21-\x7e]{32,256}$/;
const BEARER = 'Bearer ';
const MAX_PRESENTED_LENGTH = 512;

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function presented(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, 'authorization');
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

function authorized(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value !== 'string' || value.length > MAX_PRESENTED_LENGTH) return false;
  const presentedDigest = digest(value);
  // Every configured secret is compared, so the time taken does not say which one (if any) matched.
  return secrets.map(secret => digest(`${BEARER}${secret}`) === presentedDigest).includes(true);
}

/** A step that returns `{ ok: false }` (unconfigured, source or store failed) did not advance anything. */
function reportedFailure(step: unknown): boolean {
  return typeof step === 'object' && step !== null && (step as { ok?: unknown }).ok === false;
}

/**
 * `secret` is one accepted bearer secret; `secrets` is several (the platform's own `PLATFORM_INDEXER_SECRET` and
 * Vercel's `CRON_SECRET`, which a scheduled invocation presents as `Authorization: Bearer <CRON_SECRET>`). Each must
 * be 32 to 256 printable characters. A step that reports `ok: false` is returned as a failure, so a job that cannot
 * read the chain or the database shows up as failing instead of as a healthy no-op.
 */
export async function handleIndexTick(input: unknown, dependencies: unknown): Promise<TickOutcome> {
  if (typeof dependencies !== 'object' || dependencies === null) throw new Error('Index tick configuration is invalid.');
  const { secret, secrets, run } = dependencies as { secret?: unknown; secrets?: unknown; run?: unknown };
  const accepted = secrets === undefined ? [secret] : Array.isArray(secrets) && secret === undefined ? secrets : null;
  if (accepted === null || accepted.length === 0 || accepted.some(value => typeof value !== 'string' || !SECRET.test(value)) || typeof run !== 'function') {
    throw new Error('Index tick configuration is invalid.');
  }
  if (!authorized(presented(input), accepted as string[])) return Object.freeze({ ok: false, status: 'unauthorized' });
  try {
    const step = await (run as () => Promise<unknown>)();
    if (reportedFailure(step)) return Object.freeze({ ok: false, status: 'step-reported-failure', step });
    return Object.freeze({ ok: true, status: 'stepped', step });
  } catch {
    return Object.freeze({ ok: false, status: 'step-failed' });
  }
}
