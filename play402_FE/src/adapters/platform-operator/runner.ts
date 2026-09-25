/**
 * The operator's loop: every job, one bounded step each, over and over, on one machine at a time.
 *
 * A job that acted is stepped again at once (up to a limit), so a round that needs freeze, beacon, settle and three
 * payments does not wait an interval between each. A job that fails is reported, counted, and retried next cycle;
 * after `alertAfter` failures in a row the alert hook is called once, and again when the job recovers. Nothing a
 * job throws stops the others.
 *
 * `health.json` in the state directory says, per job, when it last succeeded, what it last did and how many times
 * in a row it has failed — the thing a person opens first when a round did not settle.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type JobResult = Readonly<{ line: string; acted: boolean; tx?: string }>;
export type Job = Readonly<{ name: string; step: () => Promise<JobResult> }>;

export type RunnerOptions = Readonly<{
  stateDir: string;
  intervalSeconds: number;
  /** How many consecutive steps a job that keeps acting may take in one cycle. */
  maxStepsPerCycle: number;
  alertAfter: number;
  log: (line: string) => void;
  alert?: (message: string) => Promise<void>;
  /** Stop after one cycle (for a scheduler that runs the operator itself). */
  once?: boolean;
  /** Resolves when the process is asked to stop; the loop finishes its current step and exits. */
  stopped?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}>;

type Health = Record<string, { lastOk: string | null; lastError: string | null; lastLine: string | null; consecutiveFailures: number; alerted: boolean }>;

/** One operator per state directory. A lock left by a process that is gone is taken over; a live one is refused. */
export function acquireLock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'operator.lock');
  const take = () => {
    const fd = openSync(file, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  };
  try {
    take();
  } catch {
    const pid = Number(readFileSync(file, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = Number.isSafeInteger(pid) && pid > 0; } catch { alive = false; }
    if (alive) throw new Error(`another operator (pid ${pid}) holds ${file}; two operators on one deployment would race each other's steps`);
    unlinkSync(file);
    take();
  }
  return () => { try { unlinkSync(file); } catch { /* already gone */ } };
}

export async function runLoop(jobs: readonly Job[], options: RunnerOptions): Promise<Health> {
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const health: Health = Object.fromEntries(jobs.map(job => [job.name, { lastOk: null, lastError: null, lastLine: null, consecutiveFailures: 0, alerted: false }]));
  const healthFile = path.join(options.stateDir, 'health.json');
  const writeHealth = () => writeFileSync(healthFile, `${JSON.stringify({ updatedAt: new Date(now()).toISOString(), jobs: health }, null, 2)}\n`);
  for (;;) {
    for (const job of jobs) {
      const h = health[job.name];
      for (let steps = 0; steps < options.maxStepsPerCycle; steps++) {
        if (options.stopped?.()) break;
        try {
          const result = await job.step();
          h.lastOk = new Date(now()).toISOString();
          h.lastLine = result.line;
          if (h.alerted && options.alert) await options.alert(`${job.name} recovered: ${result.line}`).catch(() => undefined);
          h.consecutiveFailures = 0;
          h.alerted = false;
          options.log(`[${job.name}] ${result.line}${result.tx ? ` (${result.tx})` : ''}`);
          if (!result.acted) break;
        } catch (error) {
          const message = describeError(error);
          h.lastError = `${new Date(now()).toISOString()} ${message}`;
          h.consecutiveFailures += 1;
          options.log(`[${job.name}] FAILED (${h.consecutiveFailures} in a row): ${message}`);
          if (h.consecutiveFailures >= options.alertAfter && !h.alerted && options.alert) {
            h.alerted = true;
            await options.alert(`${job.name} has failed ${h.consecutiveFailures} times in a row: ${message}`).catch(() => undefined);
          }
          break;
        }
      }
      writeHealth();
    }
    if (options.once || options.stopped?.()) return health;
    await sleep(options.intervalSeconds * 1000);
    if (options.stopped?.()) return health;
  }
}

/** An alert hook that POSTs `{ text }` to a webhook (Slack, a Telegram bridge, anything that takes JSON). */
export function webhookAlert(url: string): (message: string) => Promise<void> {
  return async message => {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `Playpot operator: ${message}` }) });
  };
}

/**
 * One line an operator can act on. viem's first line says only that a call reverted; why is on the lines below it,
 * and a log that kept the first line alone said "The contract function "propose" reverted." four times on the public
 * testnet while the contract was saying `InvalidRange(123211891, 123221718)`. The refusal is appended.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const first = error.message.split('\n')[0];
  // Walked by name, not by class: viem loaded twice (its ESM and its CommonJS build) is two sets of classes, and
  // `instanceof` across them is false (AUDIT-PACKAGE §6.4).
  let cause: unknown = error;
  for (let depth = 0; depth < 10 && cause !== null && typeof cause === 'object'; depth++) {
    const r = cause as { name?: string; data?: { errorName?: string; args?: readonly unknown[] }; reason?: string; signature?: string; cause?: unknown };
    if (r.name === 'ContractFunctionRevertedError') {
      if (r.data?.errorName) return `${first} ${r.data.errorName}(${(r.data.args ?? []).map(arg => String(arg)).join(', ')})`;
      if (r.reason) return `${first} ${r.reason}`;
      if (r.signature) return `${first} (unknown error ${r.signature})`;
      break;
    }
    cause = r.cause;
  }
  return first;
}
