/**
 * The public ledger read model (V0.4 p37, stage 1 subset): protocols, epochs, roots, treasury and a wallet's
 * distributions, built from indexed events, chain snapshots and the engine's leaves. Events are the account;
 * snapshots are the chain's reading at a block; the two are shown side by side and never substituted.
 */
import { BUCKET_NAMES, DAPP_CONTRACTS, PLATFORM_CONTRACTS } from './abi';
import { epochLedger, type AllocationPolicy, type EpochLedger } from './accounting';
import { ratioBps } from './format';
import type { Cursor, IndexedEvent, PlatformAddresses, Snapshot, StoredLeaf } from './indexer';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = BigInt(0);

export type AssetInfo = Readonly<{ address: string; symbol: string; decimals: number }>;
export type CostLine = Readonly<{ epochId: number; asset: string; amountAtoms: string; label: string }>;
export type ProtocolLabel = Readonly<{ name: string; kind: 'self-operated' | 'partner' | 'planned' }>;

export type LedgerConfig = Readonly<{
  chainId: number;
  addresses: PlatformAddresses;
  epoch: Readonly<{ t0: number; length: number }>;
  assets: Readonly<{ unit: AssetInfo; pot: AssetInfo }>;
  policy: AllocationPolicy;
  costs: readonly CostLine[];
  protocolLabels?: Readonly<Record<string, ProtocolLabel>>;
}>;

export type AssetAmount = Readonly<{ asset: string; symbol: string; decimals: number; amountAtoms: string }>;

export type LedgerProtocol = Readonly<{
  protocolId: number;
  name: string;
  kind: ProtocolLabel['kind'];
  receiver: string;
  agreementHash: string | null;
  revenueScopeHash: string | null;
  contributionRateBps: number | null;
  termEnd: string | null;
  settlementPolicy: 'on-chain-split' | 'periodic-settlement' | null;
  configVersion: number | null;
  contributions: readonly Readonly<{ epochId: number; asset: string; amountAtoms: string; events: number }>[];
  totalContributions: readonly Readonly<{ asset: string; amountAtoms: string }>[];
  polConfirmedAtoms: string;
  polClaimedAtoms: string;
}>;

export type LedgerRoot = Readonly<{
  rootId: number;
  status: 'proposed' | 'voided' | 'confirmed';
  epochId: number;
  protocolId: number;
  bucket: (typeof BUCKET_NAMES)[number];
  reservationId: number;
  reservationStatus: 'reserved' | 'released' | 'confirmed';
  merkleRoot: string;
  totalAtoms: string;
  fundedAtoms: string;
  claimedAtoms: string;
  claims: number;
  leafCount: number;
  challengeDeadline: string;
  confirmedAt: string | null;
  proposedAtBlock: number;
  proposedTx: string;
}>;

export type LedgerEpoch = Readonly<{
  epochId: number;
  startsAt: string;
  endsAt: string;
  status: 'closed' | 'open' | 'future' | 'unknown';
  contributions: readonly Readonly<{ asset: string; amountAtoms: string; events: number }>[];
  ledger: EpochLedger;
  roots: readonly Readonly<{ rootId: number; status: LedgerRoot['status'] }>[];
}>;

export type LedgerTreasury = Readonly<{
  snapshotBlock: number | null;
  recordedRevenue: readonly AssetAmount[];
  withdrawals: readonly (AssetAmount & { count: number })[];
  balances: readonly AssetAmount[];
  lockedPrincipalAtoms: string;
  /** Settled in the sale and not claimed yet, at the seat price; what the sale reserve owes. */
  unclaimedSaleAtoms: string;
  /** The rest of the sale reserve's balance: the sale line nobody has bought yet. Only read live with stage 2. */
  saleInventoryAtoms?: string;
  payablesAtoms: string;
  /** POT bought back on the market, by destination (V0.4 p37): burned, restocked to the reward reserve, paired into protocol-owned liquidity, delivered to partner distributions. */
  buyback: Readonly<{ burnedAtoms: string; restockedAtoms: string; pooledAtoms: string; deliveredAtoms: string }>;
  /** The seat counters V0.4 p37 requires (all zero before stage 2; the cap is null until the sale terms are frozen). */
  seats: Readonly<{ active: string; everIssued: string; unclaimed: string; reservedOpen: string; remaining: string | null; closed: string; cap: string | null }>;
  /** Principal returned to Houses so far (stage 2). */
  principalWithdrawnAtoms: string;
  /** External assets under a restriction (a strategy position, a lock); none before stage 4. */
  restrictedExternal: readonly AssetAmount[];
  supply: Readonly<{ completeSupplyAtoms: string; totalSupplyAtoms: string; committedNotMintedAtoms: string; maxSupplyEffectiveAtoms: string }> | null;
  rewardReserve: Readonly<{ balanceAtoms: string | null; releasedAtoms: string }>;
  /** `capPending`: the month has not been checkpointed yet, so the cap is the one its first use will take. */
  monthly: Readonly<{ monthId: number; capAtoms: string; capPending: boolean; committedAtoms: string; usedBps: string | null }> | null;
  buckets: readonly Readonly<{ name: (typeof BUCKET_NAMES)[number]; budgetAtoms: string; committedAtoms: string }>[];
  /** Before stage 2 nothing is locked; with the seat contracts read live, the seats inside their minimum lock. */
  unlocks: Readonly<{ status: 'none-before-stage-2' }> | Readonly<{ status: 'live'; lockedSeats: string; pendingSeats: string; nextUnlock: number | null }>;
}>;

export type PlatformLedger = Readonly<{
  configured: boolean;
  error?: string;
  /** Set when the ledger is the bundled rehearsal fixture, never for a configured chain. */
  simulated?: boolean;
  chainId: number | null;
  addresses: PlatformAddresses | null;
  assets: LedgerConfig['assets'] | null;
  epoch: LedgerConfig['epoch'] | null;
  currentEpoch: number | null;
  cursor: Readonly<{ blockNumber: number; blockHash: string; blockTimestamp: string | null }> | null;
  protocols: readonly LedgerProtocol[];
  epochs: readonly LedgerEpoch[];
  roots: readonly LedgerRoot[];
  treasury: LedgerTreasury;
  costs: readonly CostLine[];
  raw: Readonly<{ events: readonly IndexedEvent[]; snapshots: readonly Snapshot[]; leaves: readonly StoredLeaf[] }>;
}>;

export type WalletLeaf = Readonly<{
  rootId: number;
  allocationId: number;
  /** A vesting allocation is one leaf per tranche under the same allocation id (pol-engine-v2). */
  trancheId: number;
  epochId: number | null;
  bucket: string | null;
  protocolId: number;
  rawAmountAtoms: string;
  status: 'in-review' | 'claimable' | 'claimed' | 'voided' | 'locked' | 'unknown';
  /** When the tranche opens (unix seconds), as the chain answered; null when it was not read. */
  unlockAt: number | null;
  source: string;
  claim: Readonly<{ rootId: string; allocationId: string; houseId: string; rawAmount: string; trancheId: string; proof: readonly string[] }>;
}>;

export type WalletDistributions = Readonly<{
  address: string;
  asOfBlock: number | null;
  leaves: readonly WalletLeaf[];
  claimableAtoms: string;
  claimedAtoms: string;
}>;

export const POL_SOURCE = (pot: string) => `${pot} incentives · from the Playpot platform, every epoch`;

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) freezeDeep((value as Record<string, unknown>)[key]);
  }
  return value;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'bigint' ? String(value) : '0';
}

function num(value: unknown): number {
  const parsed = Number(typeof value === 'string' || typeof value === 'number' ? value : NaN);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function add(map: Map<string, bigint>, key: string, amount: string): void {
  map.set(key, (map.get(key) ?? ZERO) + BigInt(amount));
}

function assetInfo(config: LedgerConfig, address: string): Readonly<{ asset: string; symbol: string; decimals: number }> {
  const lower = address.toLowerCase();
  for (const info of [config.assets.unit, config.assets.pot]) if (info.address.toLowerCase() === lower) return { asset: lower, symbol: info.symbol, decimals: info.decimals };
  return { asset: lower, symbol: `${lower.slice(0, 6)}…`, decimals: 0 };
}

function emptyTreasury(): LedgerTreasury {
  return {
    snapshotBlock: null,
    recordedRevenue: [],
    withdrawals: [],
    balances: [],
    lockedPrincipalAtoms: '0',
    unclaimedSaleAtoms: '0',
    payablesAtoms: '0',
    buyback: { burnedAtoms: '0', restockedAtoms: '0', pooledAtoms: '0', deliveredAtoms: '0' },
    seats: { active: '0', everIssued: '0', unclaimed: '0', reservedOpen: '0', remaining: null, closed: '0', cap: null },
    principalWithdrawnAtoms: '0',
    restrictedExternal: [],
    supply: null,
    rewardReserve: { balanceAtoms: null, releasedAtoms: '0' },
    monthly: null,
    buckets: [],
    unlocks: { status: 'none-before-stage-2' },
  };
}

export function buildLedger(input: {
  config: LedgerConfig | null;
  cursor: Cursor | null;
  events: readonly IndexedEvent[];
  snapshots: readonly Snapshot[];
  leaves: readonly StoredLeaf[];
}): PlatformLedger {
  const { config, cursor } = input;
  if (config === null) {
    return freezeDeep({
      configured: false, chainId: null, addresses: null, assets: null, epoch: null, currentEpoch: null, cursor: null,
      protocols: [], epochs: [], roots: [], treasury: emptyTreasury(), costs: [], raw: { events: [], snapshots: [], leaves: [] },
    });
  }
  const all = [...input.events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  // The stage-1 books read stage-1 contracts and Rollpot only. A stage 2 to 5 event of the same name is a different
  // fact (the seat ledger's `ReservationReleased` releases seats, not a reward reservation; the partner distributor's
  // `RootFunded` funds an operating root, not a reward root), so it is kept in the raw ledger and read nowhere here.
  const events = all.filter(event => STAGE_ONE_CONTRACTS.has(event.contract));
  const snapshots = [...input.snapshots].sort((a, b) => a.blockNumber - b.blockNumber);
  const leaves = [...input.leaves].sort((a, b) => a.rootId - b.rootId || a.allocationId - b.allocationId);
  const latest = snapshots.length ? snapshots[snapshots.length - 1] : null;
  const cursorSnapshot = cursor ? snapshots.find(s => s.blockNumber === cursor.blockNumber) ?? null : null;
  const currentEpoch = latest ? num(latest.values.currentEpoch) || null : null;
  const unit = config.assets.unit.address.toLowerCase();

  // ---- protocols ----
  const protocols = new Map<number, { receiver: string; configured: IndexedEvent | null }>();
  for (const event of events) {
    if (event.name === 'ProtocolRegistered') protocols.set(num(event.args.protocolId), { receiver: str(event.args.receiver), configured: null });
    if (event.name === 'ProtocolConfigured') {
      const entry = protocols.get(num(event.args.protocolId));
      if (entry) entry.configured = event;
    }
  }
  const contributionKey = (protocolId: number, epochId: number, asset: string) => `${protocolId}:${epochId}:${asset}`;
  const contributions = new Map<string, { protocolId: number; epochId: number; asset: string; amount: bigint; events: number }>();
  for (const event of events) {
    if (event.name !== 'RevenueContributed') continue;
    const key = contributionKey(num(event.args.protocolId), num(event.args.epochId), str(event.args.asset));
    const row = contributions.get(key) ?? { protocolId: num(event.args.protocolId), epochId: num(event.args.epochId), asset: str(event.args.asset), amount: ZERO, events: 0 };
    row.amount += BigInt(str(event.args.amount));
    row.events += 1;
    contributions.set(key, row);
  }

  // ---- roots ----
  const rootRows = new Map<number, {
    proposed: IndexedEvent; voided: boolean; confirmed: IndexedEvent | null; funded: bigint; claimed: bigint; claims: number;
  }>();
  const reservationStatus = new Map<number, LedgerRoot['reservationStatus']>();
  const claimedLeaves = new Set<string>();
  for (const event of events) {
    if (event.name === 'RewardRootProposed') rootRows.set(num(event.args.rootId), { proposed: event, voided: false, confirmed: null, funded: ZERO, claimed: ZERO, claims: 0 });
    if (event.name === 'RewardRootVoided') { const row = rootRows.get(num(event.args.rootId)); if (row) row.voided = true; }
    if (event.name === 'RewardRootConfirmed') { const row = rootRows.get(num(event.args.rootId)); if (row) row.confirmed = event; }
    if (event.name === 'RootFunded') { const row = rootRows.get(num(event.args.rootId)); if (row) row.funded += BigInt(str(event.args.amount)); }
    if (event.name === 'RewardClaimed') {
      const row = rootRows.get(num(event.args.rootId));
      if (row) { row.claimed += BigInt(str(event.args.amount)); row.claims += 1; }
      claimedLeaves.add(`${num(event.args.rootId)}:${num(event.args.allocationId)}:${num(event.args.trancheId)}`);
    }
    if (event.name === 'CapitalCommitted') reservationStatus.set(num(event.args.id), 'reserved');
    if (event.name === 'ReservationReleased') reservationStatus.set(num(event.args.id), 'released');
    if (event.name === 'ReservationConfirmed') reservationStatus.set(num(event.args.id), 'confirmed');
  }
  const roots: LedgerRoot[] = [...rootRows.entries()].sort((a, b) => a[0] - b[0]).map(([rootId, row]) => {
    const reservationId = num(row.proposed.args.reservationId);
    return {
      rootId,
      status: row.voided ? 'voided' : row.confirmed ? 'confirmed' : 'proposed',
      epochId: num(row.proposed.args.epochId),
      protocolId: num(row.proposed.args.protocolId),
      bucket: BUCKET_NAMES[num(row.proposed.args.bucket)] ?? 'App',
      reservationId,
      reservationStatus: reservationStatus.get(reservationId) ?? 'reserved',
      merkleRoot: str(row.proposed.args.merkleRoot),
      totalAtoms: str(row.proposed.args.total),
      fundedAtoms: row.funded.toString(),
      claimedAtoms: row.claimed.toString(),
      claims: row.claims,
      leafCount: leaves.filter(leaf => leaf.rootId === rootId).length,
      challengeDeadline: str(row.proposed.args.challengeDeadline),
      confirmedAt: row.confirmed ? str(row.confirmed.args.confirmedAt) : null,
      proposedAtBlock: row.proposed.blockNumber,
      proposedTx: row.proposed.txHash,
    };
  });

  const protocolRows: LedgerProtocol[] = [...protocols.entries()].sort((a, b) => a[0] - b[0]).map(([protocolId, entry]) => {
    const label = config.protocolLabels?.[String(protocolId)] ?? (protocolId === 1 ? { name: 'Rollpot', kind: 'self-operated' as const } : { name: `dApp #${protocolId}`, kind: 'partner' as const });
    const own = [...contributions.values()].filter(row => row.protocolId === protocolId).sort((a, b) => a.epochId - b.epochId || a.asset.localeCompare(b.asset));
    const totals = new Map<string, bigint>();
    for (const row of own) add(totals, row.asset, row.amount.toString());
    const ownRoots = roots.filter(root => root.protocolId === protocolId);
    const configured = entry.configured;
    const policyIndex = configured ? num(configured.args.settlementPolicy) : null;
    return {
      protocolId,
      name: label.name,
      kind: label.kind,
      receiver: entry.receiver,
      agreementHash: configured ? str(configured.args.agreementHash) : null,
      revenueScopeHash: configured ? str(configured.args.revenueScopeHash) : null,
      contributionRateBps: configured ? num(configured.args.contributionRateBps) : null,
      termEnd: configured ? str(configured.args.termEnd) : null,
      settlementPolicy: policyIndex === null ? null : policyIndex === 0 ? 'on-chain-split' : 'periodic-settlement',
      configVersion: configured ? num(configured.args.configVersion) : null,
      contributions: own.map(row => ({ epochId: row.epochId, asset: row.asset, amountAtoms: row.amount.toString(), events: row.events })),
      totalContributions: [...totals.entries()].sort().map(([asset, amount]) => ({ asset, amountAtoms: amount.toString() })),
      polConfirmedAtoms: ownRoots.filter(root => root.status === 'confirmed').reduce((sum, root) => sum + BigInt(root.totalAtoms), ZERO).toString(),
      polClaimedAtoms: ownRoots.reduce((sum, root) => sum + BigInt(root.claimedAtoms), ZERO).toString(),
    };
  });

  // ---- epochs ----
  const epochIds = new Set<number>();
  for (const row of contributions.values()) epochIds.add(row.epochId);
  for (const root of roots) epochIds.add(root.epochId);
  const epochs: LedgerEpoch[] = [...epochIds].sort((a, b) => a - b).map(epochId => {
    const perAsset = new Map<string, { amount: bigint; events: number }>();
    for (const row of contributions.values()) {
      if (row.epochId !== epochId) continue;
      const cell = perAsset.get(row.asset) ?? { amount: ZERO, events: 0 };
      cell.amount += row.amount;
      cell.events += row.events;
      perAsset.set(row.asset, cell);
    }
    const costs = config.costs.filter(line => line.epochId === epochId && line.asset.toLowerCase() === unit).reduce((sum, line) => sum + BigInt(line.amountAtoms), ZERO);
    const ledger = epochLedger({
      epochId,
      contributionsAtoms: (perAsset.get(unit)?.amount ?? ZERO).toString(),
      realizedNetAtoms: '0',
      costsAtoms: costs.toString(),
      unrecoveredLossAtoms: '0',
      reserveTopUpAtoms: '0',
      approvedRetainedAtoms: '0',
      policy: config.policy,
    });
    return {
      epochId,
      startsAt: String(config.epoch.t0 + (epochId - 1) * config.epoch.length),
      endsAt: String(config.epoch.t0 + epochId * config.epoch.length),
      status: currentEpoch === null ? 'unknown' : epochId < currentEpoch ? 'closed' : epochId === currentEpoch ? 'open' : 'future',
      contributions: [...perAsset.entries()].sort().map(([asset, cell]) => ({ asset, amountAtoms: cell.amount.toString(), events: cell.events })),
      ledger,
      roots: roots.filter(root => root.epochId === epochId).map(root => ({ rootId: root.rootId, status: root.status })),
    };
  });

  // ---- treasury ----
  const revenue = new Map<string, bigint>();
  const withdrawn = new Map<string, { amount: bigint; count: number }>();
  let released = ZERO;
  for (const event of events) {
    if (event.name === 'RevenueContributed') add(revenue, str(event.args.asset), str(event.args.amount));
    if (event.name === 'Withdrawn') {
      const cell = withdrawn.get(str(event.args.asset)) ?? { amount: ZERO, count: 0 };
      cell.amount += BigInt(str(event.args.amount));
      cell.count += 1;
      withdrawn.set(str(event.args.asset), cell);
    }
    if (event.name === 'Released') released += BigInt(str(event.args.amount));
  }
  const values = latest?.values ?? null;
  const balances = Array.isArray(values?.vaultBalances) ? (values.vaultBalances as { asset: string; amount: string }[]) : [];
  const budgets = Array.isArray(values?.bucketBudgets) ? (values.bucketBudgets as unknown[]) : [];
  const committed = Array.isArray(values?.bucketCommitted) ? (values.bucketCommitted as unknown[]) : [];
  const treasury: LedgerTreasury = {
    snapshotBlock: latest ? latest.blockNumber : null,
    recordedRevenue: [...revenue.entries()].sort().map(([asset, amount]) => ({ ...assetInfo(config, asset), amountAtoms: amount.toString() })),
    withdrawals: [...withdrawn.entries()].sort().map(([asset, cell]) => ({ ...assetInfo(config, asset), amountAtoms: cell.amount.toString(), count: cell.count })),
    balances: balances.map(row => ({ ...assetInfo(config, row.asset), amountAtoms: str(row.amount) })),
    lockedPrincipalAtoms: '0',
    unclaimedSaleAtoms: '0',
    payablesAtoms: values ? str(values.distributorLiability) : '0',
    buyback: { burnedAtoms: '0', restockedAtoms: '0', pooledAtoms: '0', deliveredAtoms: '0' },
    seats: { active: '0', everIssued: '0', unclaimed: '0', reservedOpen: '0', remaining: null, closed: '0', cap: null },
    principalWithdrawnAtoms: '0',
    restrictedExternal: [],
    supply: values ? {
      completeSupplyAtoms: str(values.completeSupply),
      totalSupplyAtoms: str(values.totalSupply),
      committedNotMintedAtoms: str(values.committedNotMinted),
      maxSupplyEffectiveAtoms: str(values.maxSupplyEffective),
    } : null,
    rewardReserve: { balanceAtoms: values ? str(values.reserveBalance) : null, releasedAtoms: released.toString() },
    monthly: values ? {
      monthId: num(values.monthId),
      capAtoms: str(values.monthlyCap),
      capPending: values.monthlyCapPending === true,
      committedAtoms: str(values.monthlyCommitted),
      usedBps: ratioBps(str(values.monthlyCommitted), str(values.monthlyCap)),
    } : null,
    buckets: values ? BUCKET_NAMES.map((name, index) => ({ name, budgetAtoms: str(budgets[index]), committedAtoms: str(committed[index]) })) : [],
    unlocks: { status: 'none-before-stage-2' },
  };

  return freezeDeep({
    configured: true,
    chainId: config.chainId,
    addresses: config.addresses,
    assets: config.assets,
    epoch: config.epoch,
    currentEpoch,
    cursor: cursor ? { blockNumber: cursor.blockNumber, blockHash: cursor.blockHash, blockTimestamp: cursorSnapshot ? str(cursorSnapshot.values.blockTimestamp) : null } : null,
    protocols: protocolRows,
    epochs,
    roots,
    treasury,
    costs: config.costs,
    raw: { events: all, snapshots, leaves },
  });
}

const STAGE_ONE_CONTRACTS: ReadonlySet<string> = new Set([...PLATFORM_CONTRACTS, ...DAPP_CONTRACTS]);

/** The leaves a wallet can see, with the on-chain status of each and the exact parameters `claim` takes. */
export function walletDistributions(ledger: PlatformLedger, address: string): WalletDistributions {
  if (typeof address !== 'string' || !ADDRESS.test(address)) throw new Error('Invalid address.');
  const wallet = address.toLowerCase();
  const claimed = new Set<string>();
  for (const event of ledger.raw.events) {
    if (event.name === 'RewardClaimed') claimed.add(`${num(event.args.rootId)}:${num(event.args.allocationId)}:${num(event.args.trancheId)}`);
  }
  const pot = ledger.assets?.pot.symbol ?? 'POT';
  const leaves: WalletLeaf[] = ledger.raw.leaves.filter(leaf => leaf.beneficiary.toLowerCase() === wallet).map(leaf => {
    const root = ledger.roots.find(candidate => candidate.rootId === leaf.rootId) ?? null;
    let status: WalletLeaf['status'] = 'unknown';
    if (root) {
      if (root.status === 'voided') status = 'voided';
      else if (root.status === 'proposed') status = 'in-review';
      else if (claimed.has(`${leaf.rootId}:${leaf.allocationId}:${leaf.trancheId}`)) status = 'claimed';
      // Without the chain's unlock time, the first tranche is taken as open and later ones as not yet.
      else status = leaf.trancheId === 0 ? 'claimable' : 'locked';
    }
    return {
      rootId: leaf.rootId,
      allocationId: leaf.allocationId,
      trancheId: leaf.trancheId,
      epochId: root ? root.epochId : null,
      bucket: root ? root.bucket : null,
      protocolId: leaf.protocolId,
      rawAmountAtoms: leaf.rawAmountAtoms,
      status,
      unlockAt: null,
      source: POL_SOURCE(pot),
      claim: {
        rootId: String(leaf.rootId),
        allocationId: String(leaf.allocationId),
        houseId: String(leaf.houseId),
        rawAmount: leaf.rawAmountAtoms,
        trancheId: String(leaf.trancheId),
        proof: [...leaf.proof],
      },
    };
  });
  return summarise(wallet, ledger.cursor ? ledger.cursor.blockNumber : null, leaves);
}

function summarise(address: string, asOfBlock: number | null, leaves: readonly WalletLeaf[]): WalletDistributions {
  const sum = (status: WalletLeaf['status']) => leaves.filter(leaf => leaf.status === status).reduce((total, leaf) => total + BigInt(leaf.rawAmountAtoms), ZERO).toString();
  return freezeDeep({ address, asOfBlock, leaves: [...leaves], claimableAtoms: sum('claimable'), claimedAtoms: sum('claimed') });
}

/** The key `withUnlockTimes` reads a tranche's opening time under. */
export const unlockKey = (rootId: number, trancheId: number) => `${rootId}:${trancheId}`;

/**
 * A confirmed root's tranche opens at `confirmedAt + delay`, from the schedule the root was proposed with, and no
 * event carries that schedule. So the chain is asked: `unlocks` holds `trancheUnlockTime` for the tranches this
 * wallet holds, and `now` is the chain's clock. A leaf with a reading is claimable from that second on and locked
 * before it; a leaf without one keeps the ledger's answer. Claimed, voided and in-review leaves are not touched.
 */
export function withUnlockTimes(distributions: WalletDistributions, unlocks: ReadonlyMap<string, number>, now: number): WalletDistributions {
  const leaves = distributions.leaves.map(leaf => {
    if (leaf.status !== 'claimable' && leaf.status !== 'locked') return leaf;
    const unlockAt = unlocks.get(unlockKey(leaf.rootId, leaf.trancheId));
    if (unlockAt === undefined) return leaf;
    return { ...leaf, unlockAt, status: now >= unlockAt ? 'claimable' as const : 'locked' as const };
  });
  return summarise(distributions.address, distributions.asOfBlock, leaves);
}

/** The API shape: the ledger without the raw rows behind it. */
export function publicLedger(ledger: PlatformLedger): Omit<PlatformLedger, 'raw'> {
  const { raw: _raw, ...rest } = ledger;
  void _raw;
  return rest;
}
