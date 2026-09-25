import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { parseAtoms } from '../../modules/foundation/money';
import { identifier, invalid, record } from '../../modules/foundation/validation';
import { MemoryEventInbox, type MockEvent } from './event-inbox';
import { arrayValues, assertScope, captureJson, hashText } from './values';
import { MockStateError } from './snapshot-store';

export type BlockAnchor = Readonly<{ blockNumber: string; blockHash: string }>;
export type SealedMockBlock = Readonly<{
  scope: ScenarioScope; sourceKind: 'local-mock'; executionKind: 'no-funds-test'; completeness: 'sealed';
  blockNumber: string; blockHash: string; parentHash: string; events: readonly MockEvent[];
}>;

function fingerprint(block: SealedMockBlock): string {
  const { events, ...header } = block;
  const hashes = events.map((event) => {
    const { payload, ...metadata } = event;
    return captureJson({ ...metadata, payloadDigest: captureJson(payload).digest }).digest;
  });
  return hashText(JSON.stringify([captureJson(header).digest, hashes]));
}

/** Trusted technical source fixtures. Sealed asserts completeness; it is not a network proof. */
export class MemoryBlockArchive {
  readonly #scope: ScenarioScope;
  readonly #anchor: BlockAnchor;
  readonly #blocks = new Map<string, SealedMockBlock>();
  constructor(scope: ScenarioScope, input: BlockAnchor) {
    this.#scope = parseScenarioScope(scope);
    const data = record(input, ['blockNumber', 'blockHash'], 'block anchor');
    this.#anchor = Object.freeze({ blockNumber: parseAtoms(data.blockNumber).toString(), blockHash: identifier(data.blockHash, 'anchor hash') });
  }
  get scope(): ScenarioScope { return this.#scope; }
  get anchor(): BlockAnchor { return this.#anchor; }
  get size(): number { return this.#blocks.size; }

  add(input: unknown): SealedMockBlock {
    const data = record(input, ['scope', 'sourceKind', 'executionKind', 'completeness', 'blockNumber', 'blockHash', 'parentHash', 'events'], 'sealed block');
    if (data.sourceKind !== 'local-mock' || data.executionKind !== 'no-funds-test' || data.completeness !== 'sealed') return invalid('sealed block source');
    assertScope(this.#scope, parseScenarioScope(data.scope));
    const blockNumber = parseAtoms(data.blockNumber).toString();
    const blockHash = identifier(data.blockHash, 'blockHash');
    const parentHash = identifier(data.parentHash, 'parentHash');
    if (blockHash === this.#anchor.blockHash || blockHash === parentHash) throw new MockStateError('INVALID_BLOCK', 'Invalid block identity.');
    const parent = parentHash === this.#anchor.blockHash ? this.#anchor : this.#blocks.get(parentHash);
    if (!parent) throw new MockStateError('SOURCE_MISSING', 'Parent block is not available.');
    if (BigInt(blockNumber) !== BigInt(parent.blockNumber) + BigInt(1)) throw new MockStateError('INVALID_BLOCK', 'Block height must follow its parent.');
    const inbox = new MemoryEventInbox(this.#scope);
    const incoming = inbox.ingestMany(arrayValues(data.events));
    for (const { event } of incoming) {
      if (event.blockNumber !== blockNumber || event.blockHash !== blockHash || event.parentHash !== parentHash) throw new MockStateError('INVALID_BLOCK', 'Event belongs to a different block.');
    }
    const block: SealedMockBlock = Object.freeze({
      scope: this.#scope, sourceKind: 'local-mock', executionKind: 'no-funds-test', completeness: 'sealed',
      blockNumber, blockHash, parentHash, events: inbox.eventsForBlock(blockHash),
    });
    // Validate the same canonical representation on first insertion and on retries.
    const digest = fingerprint(block);
    const previous = this.#blocks.get(blockHash);
    if (previous) {
      if (fingerprint(previous) !== digest) throw new MockStateError('SOURCE_CONFLICT', 'Sealed block content cannot change.');
      return previous;
    }
    this.#blocks.set(blockHash, block);
    return block;
  }

  pathTo(head: string): readonly SealedMockBlock[] {
    let hash = identifier(head, 'head hash');
    const path: SealedMockBlock[] = [];
    while (hash !== this.#anchor.blockHash) {
      const block = this.#blocks.get(hash);
      if (!block) throw new MockStateError('SOURCE_MISSING', 'Requested block path is unavailable.');
      path.push(block);
      hash = block.parentHash;
    }
    return Object.freeze(path.reverse());
  }
}
