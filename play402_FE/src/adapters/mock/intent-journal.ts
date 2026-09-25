import { assertCurrentContext, parseLocalContext, parseScenarioScope, scenarioKey, scenarioScope, type LocalContext, type ScenarioScope } from '../../modules/foundation/context';
import { mockTransaction, referenceKey, virtualAccount, type MockTransactionRef, type VirtualAccountRef } from '../../modules/foundation/references';
import { parseAtoms } from '../../modules/foundation/money';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { assertScope, captureJson, hashText, MockJournalError, parseMockTransaction, type JsonValue } from './values';

type Status = 'awaiting-confirmation' | 'submitted' | 'unknown' | 'rejected' | 'confirmed' | 'failed' | 'retracted';
export type NoFundsReceipt = Readonly<{
  receiptId: string; transaction: MockTransactionRef; executionKind: 'no-funds-test';
  outcome: 'confirmed' | 'failed'; blockNumber: string; blockHash: string;
}>;
export type Intent = Readonly<{
  context: LocalContext; actor: VirtualAccountRef; requestId: string; actionType: string;
  ruleVersion: string; parameters: JsonValue; parametersDigest: string;
  createdAtMs: number; executionKind: 'no-funds-test';
}>;
export type Observation = Readonly<{
  eventId: string; transaction: MockTransactionRef; type: Exclude<Status, 'awaiting-confirmation'>;
  expectedVersion: number; observedAtMs: number;
  reasonCode?: string; receipt?: NoFundsReceipt; receiptId?: string;
}>;
export type TransactionView = Readonly<{
  ref: MockTransactionRef; intent: Intent; status: Status; version: number;
  updatedAtMs: number; history: readonly Observation[]; receipt?: NoFundsReceipt;
}>;

function parseIntent(input: unknown): Intent {
  const data = record(input, ['context', 'actor', 'requestId', 'actionType', 'ruleVersion', 'parameters', 'createdAtMs'], 'intent');
  const context = parseLocalContext(data.context);
  const actorInput = record(data.actor, ['kind', 'scope', 'accountId'], 'actor');
  if (actorInput.kind !== 'virtual-account') return invalid('actor kind');
  const actor = virtualAccount(parseScenarioScope(actorInput.scope), actorInput.accountId);
  assertScope(scenarioScope(context), actor.scope);
  const ruleVersion = identifier(data.ruleVersion, 'ruleVersion');
  const parameters = captureJson(data.parameters);
  return Object.freeze({
    context, actor, requestId: identifier(data.requestId, 'requestId'),
    actionType: identifier(data.actionType, 'actionType'), ruleVersion, parameters: parameters.value,
    parametersDigest: captureJson({ encoding: 'canonical-json-v1', ruleVersion, payloadDigest: parameters.digest }).digest,
    createdAtMs: revision(data.createdAtMs, 'createdAtMs'), executionKind: 'no-funds-test',
  });
}

function parseReceipt(input: unknown, transaction: MockTransactionRef, outcome: 'confirmed' | 'failed'): NoFundsReceipt {
  const data = record(input, ['receiptId', 'transaction', 'executionKind', 'outcome', 'blockNumber', 'blockHash'], 'receipt');
  const ref = parseMockTransaction(data.transaction);
  if (data.executionKind !== 'no-funds-test' || data.outcome !== outcome || referenceKey(ref) !== referenceKey(transaction)) return invalid('receipt binding');
  return Object.freeze({
    receiptId: identifier(data.receiptId, 'receiptId'), transaction: ref, executionKind: 'no-funds-test', outcome,
    blockNumber: parseAtoms(data.blockNumber).toString(), blockHash: identifier(data.blockHash, 'blockHash'),
  });
}

function parseObservation(input: unknown): Observation {
  const common = ['eventId', 'transaction', 'type', 'expectedVersion', 'observedAtMs'];
  const data = record(input, [...common, 'reasonCode', 'receipt', 'receiptId'], 'observation');
  const transaction = parseMockTransaction(data.transaction);
  const base = {
    eventId: identifier(data.eventId, 'eventId'), transaction,
    expectedVersion: revision(data.expectedVersion, 'expectedVersion'), observedAtMs: revision(data.observedAtMs, 'observedAtMs'),
  };
  switch (data.type) {
    case 'submitted':
      record(input, common, 'submitted observation');
      return Object.freeze({ ...base, type: data.type });
    case 'unknown':
    case 'rejected':
      record(input, [...common, 'reasonCode'], 'reason observation');
      return Object.freeze({ ...base, type: data.type, reasonCode: identifier(data.reasonCode, 'reasonCode') });
    case 'confirmed':
    case 'failed':
      record(input, [...common, 'receipt'], 'receipt observation');
      return Object.freeze({ ...base, type: data.type, receipt: parseReceipt(data.receipt, transaction, data.type) });
    case 'retracted':
      record(input, [...common, 'receiptId'], 'retraction observation');
      return Object.freeze({ ...base, type: data.type, receiptId: identifier(data.receiptId, 'receiptId') });
    default:
      return invalid('observation type');
  }
}

const transitions: Record<Observation['type'], readonly Status[]> = {
  submitted: ['awaiting-confirmation'], rejected: ['awaiting-confirmation'],
  unknown: ['submitted', 'unknown'], confirmed: ['submitted', 'unknown'], failed: ['submitted', 'unknown'],
  retracted: ['confirmed', 'failed'],
};

/**
 * Single-process, synchronous no-funds reference journal. Never executes a payment,
 * accesses a wallet, persists to disk, or authenticates the supplied context/source.
 * Future server adapters must supply trusted context and observation facts.
 */
export class MemoryIntentJournal {
  readonly #scope: ScenarioScope;
  readonly #requests = new Map<string, string>();
  readonly #transactions = new Map<string, TransactionView>();

  constructor(scope: ScenarioScope) { this.#scope = parseScenarioScope(scope); }
  get size(): number { return this.#transactions.size; }

  register(current: LocalContext, input: unknown): Readonly<{ created: boolean; transaction: TransactionView }> {
    const trusted = parseLocalContext(current);
    assertScope(this.#scope, scenarioScope(trusted));
    const intent = parseIntent(input);
    assertCurrentContext(trusted, intent.context);
    const key = JSON.stringify([scenarioKey(this.#scope), intent.actor.accountId, intent.actionType, intent.requestId]);
    const existingRef = this.#requests.get(key);
    if (existingRef !== undefined) {
      const existing = this.#transactions.get(existingRef)!;
      if (existing.intent.parametersDigest !== intent.parametersDigest) {
        throw new MockJournalError('IDEMPOTENCY_CONFLICT', 'Request identifier was already used with different parameters or rules.');
      }
      return Object.freeze({ created: false, transaction: existing });
    }
    const ref = mockTransaction(this.#scope, `mock-tx-${hashText(key)}`);
    const refKey = referenceKey(ref);
    const transaction: TransactionView = Object.freeze({
      ref, intent, status: 'awaiting-confirmation', version: 0, updatedAtMs: intent.createdAtMs, history: Object.freeze([]),
    });
    this.#requests.set(key, refKey);
    this.#transactions.set(refKey, transaction);
    return Object.freeze({ created: true, transaction });
  }

  get(input: MockTransactionRef): TransactionView | undefined {
    const ref = parseMockTransaction(input);
    assertScope(this.#scope, ref.scope);
    return this.#transactions.get(referenceKey(ref));
  }

  observe(input: unknown): TransactionView {
    const event = parseObservation(input);
    assertScope(this.#scope, event.transaction.scope);
    const key = referenceKey(event.transaction);
    const current = this.#transactions.get(key);
    if (!current) throw new MockJournalError('NOT_FOUND', 'Transaction has not been registered.');
    const previous = current.history.find((item) => item.eventId === event.eventId);
    if (previous) {
      if (captureJson(previous).canonical !== captureJson(event).canonical) {
        throw new MockJournalError('EVENT_CONFLICT', 'Observation identifier has conflicting content.');
      }
      return current; // A retry of an old observation must not regress the latest state.
    }
    if (current.version !== event.expectedVersion) throw new MockJournalError('STALE_VERSION', 'Transaction version has changed.');
    if (!transitions[event.type].includes(current.status)) throw new MockJournalError('INVALID_TRANSITION', 'Observation is not valid for the current state.');
    if (event.observedAtMs < current.updatedAtMs || current.version === Number.MAX_SAFE_INTEGER) return invalid('observation time or version');
    if (event.type === 'retracted' && event.receiptId !== current.receipt?.receiptId) return invalid('retracted receipt');
    const next: TransactionView = Object.freeze({
      ref: current.ref, intent: current.intent, status: event.type, version: current.version + 1,
      updatedAtMs: event.observedAtMs, history: Object.freeze([...current.history, event]),
      ...(event.receipt ? { receipt: event.receipt } : {}),
    });
    this.#transactions.set(key, next);
    return next;
  }
}
