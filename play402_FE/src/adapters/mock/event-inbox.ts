import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { referenceKey, type MockTransactionRef } from '../../modules/foundation/references';
import { parseAtoms } from '../../modules/foundation/money';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { arrayValues, assertScope, captureJson, hashText, MockJournalError, parseMockTransaction, type JsonValue } from './values';

export type MockEvent = Readonly<{
  eventId: string; sourceKind: 'local-mock'; executionKind: 'no-funds-test'; scope: ScenarioScope;
  blockNumber: string; blockHash: string; parentHash: string; transaction: MockTransactionRef;
  transactionIndex: number; logIndex: number; eventType: string;
  payloadVersion: 1; ruleVersion: string; payload: JsonValue;
}>;
type IngestResult = Readonly<{ duplicate: boolean; event: MockEvent }>;

function eventFingerprint(event: MockEvent): string {
  const { payload, ...metadata } = event;
  // Limits apply to the payload itself; wrapping it must not break valid retries.
  return captureJson({ ...metadata, encoding: 'canonical-json-v1', payloadDigest: captureJson(payload).digest }).digest;
}

function parseEvent(input: unknown): MockEvent {
  const data = record(input, [
    'sourceKind', 'executionKind', 'scope', 'blockNumber', 'blockHash', 'parentHash', 'transaction',
    'transactionIndex', 'logIndex', 'eventType', 'payloadVersion', 'ruleVersion', 'payload',
  ], 'mock event');
  if (data.sourceKind !== 'local-mock' || data.executionKind !== 'no-funds-test' || data.payloadVersion !== 1) return invalid('mock event version or source');
  const scope = parseScenarioScope(data.scope);
  const transaction = parseMockTransaction(data.transaction);
  assertScope(scope, transaction.scope);
  const blockHash = identifier(data.blockHash, 'blockHash');
  const parentHash = identifier(data.parentHash, 'parentHash');
  if (blockHash === parentHash) return invalid('block parent');
  const logIndex = revision(data.logIndex, 'logIndex');
  // logIndex is block-global, so a different transaction cannot reuse the same slot.
  const eventId = `mock-event-${hashText(JSON.stringify([scenarioKey(scope), blockHash, logIndex]))}`;
  return Object.freeze({
    eventId, sourceKind: 'local-mock', executionKind: 'no-funds-test', scope,
    blockNumber: parseAtoms(data.blockNumber).toString(), blockHash, parentHash,
    transaction, transactionIndex: revision(data.transactionIndex, 'transactionIndex'), logIndex,
    eventType: identifier(data.eventType, 'eventType'), payloadVersion: 1,
    ruleVersion: identifier(data.ruleVersion, 'ruleVersion'), payload: captureJson(data.payload).value,
  });
}

/** Branch-aware receipt inbox, not a canonical-chain selector, indexer or database. */
export class MemoryEventInbox {
  readonly #scope: ScenarioScope;
  #events = new Map<string, MockEvent>();

  constructor(scope: ScenarioScope) { this.#scope = parseScenarioScope(scope); }
  get size(): number { return this.#events.size; }

  ingest(input: unknown): IngestResult { return this.ingestMany([input])[0]; }

  /** All-or-nothing within this synchronous memory instance, not a database transaction. */
  ingestMany(input: readonly unknown[]): readonly IngestResult[] {
    const inputs = arrayValues(input);
    const staged = new Map(this.#events);
    const results: IngestResult[] = [];
    for (const raw of inputs) {
      const event = parseEvent(raw);
      assertScope(this.#scope, event.scope);
      const previous = staged.get(event.eventId);
      if (previous) {
        if (eventFingerprint(previous) !== eventFingerprint(event)) {
          throw new MockJournalError('EVENT_CONFLICT', 'Event position has conflicting content.');
        }
        results.push(Object.freeze({ duplicate: true, event: previous }));
        continue;
      }
      const txKey = referenceKey(event.transaction);
      for (const other of staged.values()) {
        if (other.blockHash !== event.blockHash) continue;
        const sameTransaction = referenceKey(other.transaction) === txKey;
        if (other.blockNumber !== event.blockNumber || other.parentHash !== event.parentHash ||
            (other.transactionIndex === event.transactionIndex) !== sameTransaction ||
            (other.logIndex < event.logIndex && other.transactionIndex > event.transactionIndex) ||
            (other.logIndex > event.logIndex && other.transactionIndex < event.transactionIndex)) {
          throw new MockJournalError('EVENT_CONFLICT', 'Block metadata or transaction positions conflict.');
        }
      }
      staged.set(event.eventId, event);
      results.push(Object.freeze({ duplicate: false, event }));
    }
    this.#events = staged;
    return Object.freeze(results);
  }

  eventsForBlock(block: string): readonly MockEvent[] {
    const blockHash = identifier(block, 'blockHash');
    return Object.freeze([...this.#events.values()].filter((event) => event.blockHash === blockHash).sort((a, b) => a.logIndex - b.logIndex));
  }
}
