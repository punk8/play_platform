/**
 * The epoch rewards job: once an epoch has closed, turn its chain facts into PoL reward roots, one bounded step at
 * a time — checkpoint the month, build and keep the snapshot, propose each root, publish the claim proofs, and
 * hand the Safe the file that confirms the roots once their challenge period is over.
 *
 * Everything the job touches arrives as a dependency, so this file holds no key, no client and no clock; the chain
 * side is `epoch-chain.ts`. The snapshot and the engine's output are written down **before** the first root is
 * proposed: a crash between two proposals resumes from the record instead of recomputing roots whose ids were
 * already taken. `activeRootOf` on chain is the other half of that — a root that already exists is never proposed
 * twice, whoever proposed it.
 *
 * Prices are inputs. With no market price or no NAV the engine pauses the epoch (V0.4 page 20: new confirmations
 * pause while the price or b is invalid),
 * the job records the pause and its reason, and nothing is proposed.
 */
import { computeEpochRewards } from '../pol-reward-engine/index';
import { buildEpochSnapshot, type ContributionFact, type EpochSnapshot, type HistoryFact, type TicketFact } from '../pol-reward-engine/snapshot';

export type Hex = `0x${string}`;

export type EpochProtocol = Readonly<{ protocolId: number; label: string; affiliated: boolean; userShareBps: number; operator: string }>;

export type EpochJobConfig = Readonly<{
  chainId: number;
  protocols: readonly EpochProtocol[];
  scheduleId: number;
  /** Each allocation's share per tranche of schedule `scheduleId`, adding up to 10000 (V0.4 p21: stated, never defaulted). */
  tranchesBps: readonly number[];
  rightsVersion: string;
  eligibilityVersion: string;
  units: Readonly<{ potUnit: string; stablecoinUnit: string; priceScale: string }>;
  caps: Readonly<{ marketCapBps: number; navCapBps: number; singleDappCapBps: number; affiliatedCapBps: number }>;
  launchApp: Readonly<{ protocolId: number | null; perEpochAtoms: string; deadlineEpoch: number }>;
  maxAgeBlocks: number;
  /** How long after an epoch closes the job waits before reading it: enough blocks on top of its last one that a
   * reorganisation cannot take a contribution back out. */
  graceSeconds: number;
}>;

export type EpochFacts = Readonly<{
  fromBlock: number;
  toBlock: number;
  contributions: readonly ContributionFact[];
  tickets: readonly TicketFact[];
  history: Readonly<Record<number, readonly HistoryFact[]>>;
  appAvailableAtoms: string;
  launchBudgetLeftAtoms: string;
  rootCount: number;
  ledgerVersion: number;
  distributor: string;
  pot: string;
}>;

export type PriceReading = Readonly<{ marketReferencePriceScaled: string | null; marketBlock: number | null; navScaled: string | null; navBlock: number | null }>;

export type ProposalRecord = Readonly<{ rootId: number; protocolId: number; bucket: number; total: string; tx: Hex | null; skipped?: 'already-on-chain' }>;

export type EpochRecord = {
  epochId: number;
  status: 'built' | 'proposed' | 'published' | 'paused' | 'empty';
  reason: string | null;
  snapshot: EpochSnapshot | null;
  engine: ReturnType<typeof computeEpochRewards> | null;
  proposals: ProposalRecord[];
  leavesPublished: boolean;
  confirmFile: string | null;
};

export type EpochDeps = Readonly<{
  chainTime: () => Promise<number>;
  calendar: () => Promise<Readonly<{ t0: number; length: number; currentEpoch: number }>>;
  monthCheckpointed: (epochId: number) => Promise<boolean>;
  /** How many tranches the reward manager's schedule has; 0 for an id nobody registered. */
  scheduleTranches: (scheduleId: number) => Promise<number>;
  checkpoint: (epochId: number) => Promise<Hex>;
  facts: (epochId: number, windowStart: number, windowEnd: number) => Promise<EpochFacts>;
  prices: (block: number) => Promise<PriceReading>;
  activeRoot: (protocolId: number, epochId: number, bucket: number) => Promise<number>;
  live: () => Promise<Readonly<{ rootCount: number; ledgerVersion: number }>>;
  propose: (input: Readonly<Record<string, unknown>>) => Promise<Hex>;
  publishLeaves: (leaves: readonly Readonly<Record<string, unknown>>[]) => Promise<void>;
  writeConfirmFile: (epochId: number, rootIds: readonly number[]) => Promise<string>;
  load: (epochId: number) => Promise<EpochRecord | null>;
  save: (record: EpochRecord) => Promise<void>;
  /** The last epoch this job finished (published, paused or empty); 0 before the first. */
  lastDone: () => Promise<number>;
}>;

export type EpochStep = Readonly<{ action: 'none' | 'checkpoint' | 'build' | 'propose' | 'publish' | 'paused' | 'empty'; epochId: number | null; line: string; tx?: Hex }>;

export class EpochJobError extends Error {}

const ZERO = BigInt(0);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** The time window of epoch `e` (1-based): [t0 + (e−1)·L, t0 + e·L). */
export function epochWindow(t0: number, length: number, epochId: number): Readonly<{ start: number; end: number }> {
  if (!Number.isSafeInteger(epochId) || epochId < 1) throw new EpochJobError('epoch ids start at 1');
  return Object.freeze({ start: t0 + (epochId - 1) * length, end: t0 + epochId * length });
}

/** The snapshot frame for one epoch: chain facts, prices and the configured policy. Pure. */
export function snapshotFor(config: EpochJobConfig, epochId: number, facts: EpochFacts, price: PriceReading): EpochSnapshot {
  const launch = config.launchApp.protocolId !== null && epochId <= config.launchApp.deadlineEpoch
    ? min(BigInt(facts.launchBudgetLeftAtoms), BigInt(config.launchApp.perEpochAtoms))
    : ZERO;
  return buildEpochSnapshot({
    chainId: config.chainId, epochId, blockRange: { fromBlock: facts.fromBlock, toBlock: facts.toBlock },
    distributor: facts.distributor, asset: facts.pot, nextRootId: facts.rootCount + 1, ledgerVersion: facts.ledgerVersion,
    scheduleId: config.scheduleId, tranchesBps: config.tranchesBps, rightsVersion: config.rightsVersion, eligibilityVersion: config.eligibilityVersion,
    units: config.units,
    price: { ...price, maxAgeBlocks: config.maxAgeBlocks },
    budget: { appBudgetAtoms: facts.appAvailableAtoms, launchAppBudgetAtoms: launch.toString(), launchAppProtocolId: config.launchApp.protocolId, ...config.caps },
  }, config.protocols.map(protocol => ({
    ...protocol,
    contributions: facts.contributions.filter(fact => fact.protocolId === protocol.protocolId),
    history: facts.history[protocol.protocolId] ?? [],
    tickets: facts.tickets,
  })));
}

/**
 * One step. Picks the oldest closed epoch this job has not finished, and does the single next thing it needs.
 * Returns what it did; throws only for a state a person has to look at.
 */
export async function runEpochStep(config: EpochJobConfig, deps: EpochDeps): Promise<EpochStep> {
  const { t0, length, currentEpoch } = await deps.calendar();
  const epochId = (await deps.lastDone()) + 1;
  if (epochId >= currentEpoch) return Object.freeze({ action: 'none' as const, epochId: null, line: `epoch ${currentEpoch} is still running; nothing closed is left to process` });
  const window = epochWindow(t0, length, epochId);
  const now = await deps.chainTime();
  if (now < window.end + config.graceSeconds) {
    return Object.freeze({ action: 'none' as const, epochId, line: `epoch ${epochId} closed ${now - window.end}s ago; waiting ${config.graceSeconds}s before reading it` });
  }

  // The monthly cap is measured against the complete supply fixed at the start of the month a root is reserved in.
  if (!(await deps.monthCheckpointed(currentEpoch))) {
    const tx = await deps.checkpoint(currentEpoch);
    return Object.freeze({ action: 'checkpoint' as const, epochId, line: `checkpoint month ${currentEpoch} before reserving epoch ${epochId}'s roots`, tx });
  }

  let record = await deps.load(epochId);
  // No record, or one whose snapshot was discarded because the ledger moved before anything was proposed.
  if (record === null || (record.status === 'built' && record.snapshot === null)) {
    // A leaf for a tranche the schedule does not have could never be claimed, and its POT would sit in the
    // distributor for good. The split and the schedule are two decisions; they have to agree before any root exists.
    const tranches = await deps.scheduleTranches(config.scheduleId);
    if (tranches !== config.tranchesBps.length) {
      throw new EpochJobError(tranches === 0
        ? `schedule ${config.scheduleId} is not registered on the reward manager. A person has to look.`
        : `schedule ${config.scheduleId} has ${tranches} tranche(s) on chain and the policy splits into ${config.tranchesBps.length}. A person has to look.`);
    }
    const facts = await deps.facts(epochId, window.start, window.end);
    const price = await deps.prices(facts.toBlock);
    const snapshot = snapshotFor(config, epochId, facts, price);
    const engine = computeEpochRewards(snapshot);
    const status = engine.status === 'paused' ? 'paused' : engine.proposals.length === 0 ? 'empty' : 'built';
    record = {
      epochId, status, reason: engine.status === 'paused' ? String(engine.pauseReason) : status === 'empty' ? 'no contribution produced a root' : null,
      snapshot, engine, proposals: [], leavesPublished: false, confirmFile: null,
    };
    await deps.save(record);
    const line = status === 'paused' ? `epoch ${epochId} paused: ${record.reason}` : status === 'empty' ? `epoch ${epochId} has nothing to distribute` : `epoch ${epochId}: E_app ${engine.eAppAtoms} (${engine.bindingTerm}), ${engine.proposals.length} root(s) to propose`;
    return Object.freeze({ action: status === 'built' ? 'build' as const : status, epochId, line });
  }
  if (record.status === 'paused' || record.status === 'empty' || record.status === 'published') {
    throw new EpochJobError(`epoch ${epochId} is recorded as ${record.status} but was not counted as done`);
  }

  const engine = record.engine!;
  const snapshot = record.snapshot!;
  if (record.status === 'built') {
    const index = record.proposals.length;
    const proposal = engine.proposals[index];
    const live = await deps.live();
    const onChain = await deps.activeRoot(proposal.protocolId, proposal.epochId, proposal.bucket);
    if (onChain !== 0) {
      // Proposed already (a crash after the transaction and before the record): take the chain's word.
      if (onChain !== proposal.rootId) throw new EpochJobError(`epoch ${epochId}: root ${onChain} exists for this slot, the engine built ${proposal.rootId}. A person has to look.`);
      record.proposals.push({ rootId: proposal.rootId, protocolId: proposal.protocolId, bucket: proposal.bucket, total: proposal.total, tx: null, skipped: 'already-on-chain' });
    } else {
      if (live.rootCount + 1 !== proposal.rootId) throw new EpochJobError(`epoch ${epochId}: the next root id is ${live.rootCount + 1}, the engine built ${proposal.rootId}. Something else proposed a root.`);
      const expectedLedgerVersion = snapshot.ledgerVersion + index;
      if (live.ledgerVersion !== expectedLedgerVersion) {
        if (index === 0) {
          // Nothing of this epoch is on chain yet: forget the snapshot and build it again from the ledger as it is.
          await deps.save({ ...record, status: 'built', proposals: [], snapshot: null, engine: null, reason: 'ledger-moved' });
          return Object.freeze({ action: 'none' as const, epochId, line: `epoch ${epochId}: the budget ledger moved (${live.ledgerVersion}, snapshot ${snapshot.ledgerVersion}); rebuilding` });
        }
        throw new EpochJobError(`epoch ${epochId}: the budget ledger moved between two roots of the same epoch (${live.ledgerVersion}, expected ${expectedLedgerVersion}). A person has to look.`);
      }
      const tx = await deps.propose({
        rootId: proposal.rootId, epochId: proposal.epochId, protocolId: proposal.protocolId, bucket: proposal.bucket, total: proposal.total,
        leafCount: proposal.leafCount, merkleRoot: proposal.merkleRoot, snapshotHash: proposal.snapshotHash, calculationVersion: proposal.calculationVersion,
        rightsVersion: proposal.rightsVersion, eligibilityVersion: proposal.eligibilityVersion, scheduleId: proposal.scheduleId, expectedLedgerVersion,
      });
      record.proposals.push({ rootId: proposal.rootId, protocolId: proposal.protocolId, bucket: proposal.bucket, total: proposal.total, tx });
    }
    if (record.proposals.length === engine.proposals.length) record.status = 'proposed';
    await deps.save(record);
    const last = record.proposals[record.proposals.length - 1];
    return Object.freeze({ action: 'propose' as const, epochId, line: `epoch ${epochId}: root ${last.rootId} (${last.total} atoms) ${last.skipped ? 'was already on chain' : 'proposed'}`, ...(last.tx ? { tx: last.tx } : {}) });
  }

  // Proposed: publish every leaf with its proof, then the Safe's confirmation file, then the epoch is done.
  if (!record.leavesPublished) {
    const leaves = engine.roots.flatMap(root => root.leaves.map(leaf => ({
      rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, houseId: leaf.houseId, asset: leaf.asset,
      rawAmountAtoms: leaf.rawAmountAtoms, trancheId: leaf.trancheId, proof: leaf.proof, protocolId: root.protocolId, bucket: root.bucketIndex,
    })));
    await deps.publishLeaves(leaves);
    record.leavesPublished = true;
    await deps.save(record);
    return Object.freeze({ action: 'publish' as const, epochId, line: `epoch ${epochId}: ${leaves.length} claim proofs published` });
  }
  record.confirmFile = await deps.writeConfirmFile(epochId, record.proposals.map(p => p.rootId));
  record.status = 'published';
  await deps.save(record);
  return Object.freeze({ action: 'publish' as const, epochId, line: `epoch ${epochId} done: the Safe confirms root(s) ${record.proposals.map(p => p.rootId).join(', ')} from ${record.confirmFile}` });
}
