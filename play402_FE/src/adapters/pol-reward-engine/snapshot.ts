/**
 * Canonical epoch snapshot builder: turns chain facts (contribution events, ticket purchases, budget and price
 * readings) into exactly the input `computeEpochRewards` accepts. Pure: the caller reads the chain, this
 * module only filters, merges and orders, so two builders fed the same facts write the same snapshot.
 *
 * Rules (P3-POL-REWARD-CONTRACT.md section 6, two-token contract section 3): contributions are the epoch's
 * `RevenueContributed` receipts; a wallet's weight is its eligible amount per round, merged within a round
 * and summed across rounds by the engine; history is at most the three previous epochs. The snapshot is always
 * the current engine version, so it always states its tranche split: the frame has to name one.
 */
import { DESIGN_VERSION, ENGINE_VERSION } from './index';

export type ContributionFact = Readonly<{ txHash: string; amountAtoms: string; epochId: number; protocolId: number }>;
export type TicketFact = Readonly<{ roundId: number; buyer: string; amountAtoms: string }>;
export type HistoryFact = Readonly<{ epochId: number; contributionAtoms: string }>;

export type ProtocolFacts = Readonly<{
  protocolId: number;
  label: string;
  affiliated: boolean;
  userShareBps: number;
  operator: string;
  contributions: readonly ContributionFact[];
  history: readonly HistoryFact[];
  tickets: readonly TicketFact[];
}>;

export type SnapshotFrame = Readonly<{
  chainId: number;
  epochId: number;
  blockRange: Readonly<{ fromBlock: number; toBlock: number }>;
  distributor: string;
  asset: string;
  nextRootId: number;
  ledgerVersion: number;
  scheduleId: number;
  /** Each allocation's share per tranche of schedule `scheduleId`, adding up to 10000 (V0.4 p21). */
  tranchesBps: readonly number[];
  rightsVersion: string;
  eligibilityVersion: string;
  units: Readonly<{ potUnit: string; stablecoinUnit: string; priceScale: string }>;
  price: Readonly<{ marketReferencePriceScaled: string | null; marketBlock: number | null; navScaled: string | null; navBlock: number | null; maxAgeBlocks: number }>;
  budget: Readonly<{
    appBudgetAtoms: string;
    launchAppBudgetAtoms: string;
    launchAppProtocolId: number | null;
    marketCapBps: number;
    navCapBps: number;
    singleDappCapBps: number;
    affiliatedCapBps: number;
  }>;
}>;

const MAX_HISTORY = 3;

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) freezeDeep((value as Record<string, unknown>)[key]);
  }
  return value;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The engine's input for one epoch, built from facts the caller read from the chain. */
export function buildEpochSnapshot(frame: SnapshotFrame, protocols: readonly ProtocolFacts[]) {
  const rows = [...protocols].sort((a, b) => a.protocolId - b.protocolId).map(protocol => {
    const contributions = protocol.contributions
      .filter(fact => fact.epochId === frame.epochId && fact.protocolId === protocol.protocolId)
      .map(fact => ({ txHash: fact.txHash.toLowerCase(), amountAtoms: fact.amountAtoms }))
      .sort((a, b) => compare(a.txHash, b.txHash) || compare(a.amountAtoms, b.amountAtoms));
    const history = [...protocol.history]
      .filter(fact => fact.epochId < frame.epochId)
      .sort((a, b) => b.epochId - a.epochId)
      .slice(0, MAX_HISTORY)
      .sort((a, b) => a.epochId - b.epochId)
      .map(fact => ({ epochId: fact.epochId, contributionAtoms: fact.contributionAtoms }));
    const rounds = new Map<number, Map<string, bigint>>();
    for (const ticket of protocol.tickets) {
      const wallet = ticket.buyer.toLowerCase();
      const round = rounds.get(ticket.roundId) ?? new Map<string, bigint>();
      round.set(wallet, (round.get(wallet) ?? BigInt(0)) + BigInt(ticket.amountAtoms));
      rounds.set(ticket.roundId, round);
    }
    const participation = [...rounds.entries()].sort((a, b) => a[0] - b[0]).map(([roundId, entries]) => ({
      roundId,
      entries: [...entries.entries()].sort((a, b) => compare(a[0], b[0])).map(([wallet, amount]) => ({ wallet, eligibleAtoms: amount.toString() })),
    }));
    return {
      protocolId: protocol.protocolId,
      label: protocol.label,
      affiliated: protocol.affiliated,
      userShareBps: protocol.userShareBps,
      operator: protocol.operator.toLowerCase(),
      contributions,
      history,
      participation,
    };
  });
  return freezeDeep({
    engineVersion: ENGINE_VERSION,
    designVersion: DESIGN_VERSION,
    chainId: frame.chainId,
    epochId: frame.epochId,
    blockRange: { fromBlock: frame.blockRange.fromBlock, toBlock: frame.blockRange.toBlock },
    distributor: frame.distributor.toLowerCase(),
    asset: frame.asset.toLowerCase(),
    nextRootId: frame.nextRootId,
    ledgerVersion: frame.ledgerVersion,
    scheduleId: frame.scheduleId,
    rightsVersion: frame.rightsVersion,
    eligibilityVersion: frame.eligibilityVersion,
    units: { ...frame.units },
    price: { ...frame.price },
    budget: { ...frame.budget },
    protocols: rows,
    tranchesBps: [...frame.tranchesBps],
  });
}

export type EpochSnapshot = ReturnType<typeof buildEpochSnapshot>;
