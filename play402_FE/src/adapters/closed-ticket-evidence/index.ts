import { assetGenesisKey } from '../mock/asset-genesis';
import { participationKey, StoredParticipation } from '../mock/participation-ledger';
import { parseParticipationRound, type ParticipationRound } from '../mock/participation-values';
import { MemorySnapshotStore, parseSnapshot, snapshotKeyId } from '../mock/snapshot-store';
import { arrayValues, assertScope, captureJson, hashText } from '../mock/values';
import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { parseTicketCount } from '../../modules/foundation/money';
import { parseSimulatedAsset, type SimulatedAssetRef } from '../../modules/foundation/references';
import { invalid, record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_EVIDENCE' | 'ROUND_NOT_CLOSED' | 'TICKET_OUT_OF_RANGE';
const messages: Record<ErrorCode, string> = {
  INVALID_EVIDENCE: 'Closed ticket evidence is invalid.',
  ROUND_NOT_CLOSED: 'The supplied round has not reached its cutoff.',
  TICKET_OUT_OF_RANGE: 'The requested ticket is outside the supplied roster.',
};

export class ClosedTicketEvidenceError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'ClosedTicketEvidenceError';
  }
}

type ParticipationView = ReturnType<StoredParticipation['read']>;
type Position = Readonly<{ revision: number; digest: string }>;
export type ClosedTicketEvidence = Readonly<{
  schemaVersion: 1;
  executionKind: 'simulated-closed-ticket-evidence';
  assurance: 'supplied-checkpoints-only';
  scope: ScenarioScope; round: ParticipationRound; asset: SimulatedAssetRef; genesisDigest: string;
  source: Readonly<{ genesis: Position; clock: Position; participation: Position; nowMs: number }>;
  roster: Readonly<{ unitPriceAtoms: string; totalTickets: string; totalAmountAtoms: string; entries: ParticipationView['entries'] }>;
  ticketSetDigest: string;
}>;

function guarded<T>(operation: () => T): T {
  try { return operation(); }
  catch { throw new ClosedTicketEvidenceError('INVALID_EVIDENCE'); }
}

function detached<T>(value: T): T {
  return captureJson(value).value as unknown as T;
}

/** Reads only copied checkpoints, not a caller-supplied store or live authority. */
function evidenceFromSafeInput(safe: unknown): ClosedTicketEvidence {
  const data = record(safe, ['scope', 'round', 'asset', 'genesisDigest', 'checkpoints'], 'closed ticket source');
  const scope = parseScenarioScope(data.scope);
  const round = parseParticipationRound(data.round);
  const asset = parseSimulatedAsset(data.asset);
  assertScope(scope, asset.scope);
  const genesisDigest = data.genesisDigest;
  if (typeof genesisDigest !== 'string' || !/^[a-f0-9]{64}$/.test(genesisDigest)) invalid('genesis digest');
  const snapshots = arrayValues(data.checkpoints).map(parseSnapshot);
  const expectedKeys = [assetGenesisKey(scope), { scope, namespace: 'clock', recordId: 'default' }, participationKey(scope)].map(snapshotKeyId);
  if (snapshots.length !== 3 || new Set(snapshots.map(row => snapshotKeyId(row.key))).size !== 3 ||
      snapshots.some(row => !expectedKeys.includes(snapshotKeyId(row.key)))) invalid('source checkpoint keys');
  const [genesis, clock, participation] = expectedKeys.map(key => snapshots.find(row => snapshotKeyId(row.key) === key)!);
  const ledger = new StoredParticipation(new MemorySnapshotStore(snapshots), scope).read();
  const actualRound: ParticipationRound = {
    roundId: ledger.round.roundId, ruleVersion: ledger.round.ruleVersion, assetId: ledger.round.assetId,
    opensAtMs: ledger.round.opensAtMs, closesAtMs: ledger.round.closesAtMs, limits: ledger.round.limits,
  };
  if (captureJson(round).canonical !== captureJson(actualRound).canonical ||
      captureJson(asset).canonical !== captureJson(ledger.vault.asset).canonical ||
      genesisDigest !== ledger.genesisDigest) invalid('source binding');

  let total = BigInt(0);
  let amount = BigInt(0);
  const unitPriceAtoms = ledger.round.unitPriceAtoms;
  for (const entry of ledger.entries) {
    const count = BigInt(entry.ticketCount);
    if (BigInt(entry.firstTicket) !== total + BigInt(1) || BigInt(entry.lastTicket) !== total + count ||
        BigInt(entry.amountAtoms) !== count * BigInt(unitPriceAtoms)) invalid('ticket interval');
    total += count;
    amount += BigInt(entry.amountAtoms);
  }
  if (total.toString() !== ledger.round.totalTickets || amount.toString() !== ledger.vault.amountAtoms) invalid('ticket totals');
  const roster = { unitPriceAtoms, totalTickets: total.toString(), totalAmountAtoms: amount.toString(), entries: ledger.entries };
  const identity = { schemaVersion: 1, scope, round, asset, genesisDigest, roster };
  const ticketSetDigest = hashText(`play402-closed-ticket-evidence-v1:${captureJson(identity).canonical}`);
  const position = (row: typeof genesis): Position => ({ revision: row.revision, digest: row.digest });
  return detached({
    schemaVersion: 1, executionKind: 'simulated-closed-ticket-evidence', assurance: 'supplied-checkpoints-only',
    scope, round, asset, genesisDigest,
    source: { genesis: position(genesis), clock: position(clock), participation: position(participation), nowMs: ledger.clock.nowMs },
    roster, ticketSetDigest,
  });
}

function requireCutoff(evidence: ClosedTicketEvidence): void {
  if (evidence.source.nowMs < evidence.round.closesAtMs) throw new ClosedTicketEvidenceError('ROUND_NOT_CLOSED');
}

/** Self-consistency of a supplied archive is not proof of its latestness or authenticity. */
export function inspectClosedTicketEvidence(input: unknown): ClosedTicketEvidence {
  const evidence = guarded(() => evidenceFromSafeInput(captureJson(input).value));
  requireCutoff(evidence);
  return evidence;
}

/** Locates an inspection parameter; never selects or persists a winner. */
export function locateClosedTicket(input: unknown) {
  const { evidence, ticketNumber } = guarded(() => {
    const data = record(captureJson(input).value, ['source', 'ticketNumber'], 'ticket lookup');
    const ticketNumber = parseTicketCount(data.ticketNumber).toString();
    return { evidence: evidenceFromSafeInput(data.source), ticketNumber };
  });
  requireCutoff(evidence);
  const ticket = BigInt(ticketNumber);
  if (ticket > BigInt(evidence.roster.totalTickets)) throw new ClosedTicketEvidenceError('TICKET_OUT_OF_RANGE');
  const entries = evidence.roster.entries;
  let left = 0;
  let right = entries.length - 1;
  while (left <= right) {
    const middle = left + Math.floor((right - left) / 2);
    const entry = entries[middle];
    if (ticket < BigInt(entry.firstTicket)) right = middle - 1;
    else if (ticket > BigInt(entry.lastTicket)) left = middle + 1;
    else return guarded(() => detached({ evidence, ticket: {
      ticketNumber, accountId: entry.accountId, transactionId: entry.transactionId,
      firstTicket: entry.firstTicket, lastTicket: entry.lastTicket,
    } }));
  }
  throw new ClosedTicketEvidenceError('INVALID_EVIDENCE');
}
