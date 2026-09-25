/**
 * One step of the round operator.
 *
 * This file **holds no key and imports no chain client**. It takes a reader and a sender, so what it does is
 * testable without a chain and what it is allowed to do is decided by whoever hands it the sender — see
 * `chain.ts`, which is the only place a key is used and which can sign exactly four functions.
 */
import { decideNextAction, renderAction, type OperatorAction, type OperatorRead } from './index';

export type OperatorChain = Readonly<{
  /** A **fresh** read, every time. The decision is never taken from a cached view of the last run. */
  read: () => Promise<OperatorRead>;
  /** Sends exactly the action it is given. */
  send: (action: OperatorAction) => Promise<Readonly<{ hash: string }>>;
}>;

export type StepResult = Readonly<{
  action: OperatorAction;
  line: string;
  /** Absent when the action was `none`: nothing was sent, so there is nothing to point at. */
  hash?: string;
}>;

/**
 * Reads, decides, and does **one** thing — or nothing, with a reason.
 *
 * A scheduler retries and a machine restarts mid-transaction. Neither matters here: the read is fresh, every
 * action the decision can return is one the contract itself refuses to repeat, and the worst a double-fire
 * does is send a transaction that reverts.
 */
export async function runOperatorStep(
  chain: OperatorChain,
  log: (line: string) => void = () => undefined,
): Promise<StepResult> {
  const read = await chain.read();
  const action = decideNextAction(read);
  const line = renderAction(action);
  if (action.kind === 'none') {
    log(line);
    return Object.freeze({ action, line });
  }
  const { hash } = await chain.send(action);
  log(`${line} - ${hash}`);
  return Object.freeze({ action, line, hash });
}
