/**
 * View models for the platform pages: every number the pages show is produced here from the public ledger,
 * formatted as strings, so the page data contract can be tested without rendering React.
 */
import { formatAtoms, formatBps, formatUtc } from './format';
import type { PlatformLedger } from './read-model';

export type Symbols = Readonly<{ play: string; pot: string }>;

export const PLATFORM_NAV = Object.freeze([
  { label: 'Kingdom', href: '/kingdom' },
  { label: 'Founding', href: '/founding' },
  { label: 'My House', href: '/house' },
  { label: 'Distributions', href: '/distributions' },
  { label: 'Support', href: '/support' },
  { label: 'Treasury', href: '/treasury' },
  { label: 'Bond', href: '/bond' },
  { label: 'Rollpot', href: '/rollpot' },
] as const);

/** The four fixed disclosures (plan 6.4); the token symbol comes from configuration, never from copy. */
export const disclosuresFor = (pot: string) => Object.freeze([
  'Owning a House is not equity in any company or dApp.',
  'Distributions can be zero in a period with no surplus.',
  `Principal comes back as the same number of ${pot}, not as ETH.`,
  'Launch subsidies are shown apart from operating distributions.',
] as const);
export const DISCLOSURES = disclosuresFor('POT');

export const POL_SOURCE_LABEL = (pot: string) => `${pot} incentives · from the Playpot platform, every epoch`;
export const PLAY_SOURCE_LABEL = (play: string) => `${play} rewards · from Rollpot, every round`;

export type ViewState = 'ready' | 'empty' | 'unconfigured' | 'error';
type Gate = Readonly<{ state: Exclude<ViewState, 'ready'>; message: string }>;

const MESSAGES: Record<Exclude<ViewState, 'ready'>, string> = {
  error: 'The public ledger could not be read. Try again in a moment.',
  unconfigured: 'The platform is not connected to a chain yet. Nothing on this page is live.',
  empty: 'No indexed blocks yet. The ledger fills in as the indexer runs.',
};

type LedgerLike = Partial<PlatformLedger> & { configured: boolean; error?: string; simulated?: boolean };

function gate(ledger: LedgerLike): Gate | null {
  if (ledger.error) return { state: 'error', message: MESSAGES.error };
  if (!ledger.configured) return { state: 'unconfigured', message: MESSAGES.unconfigured };
  if (!ledger.cursor) return { state: 'empty', message: MESSAGES.empty };
  return null;
}

function money(atoms: string, decimals: number, symbol: string, fraction = 2): string {
  return `${formatAtoms(atoms, decimals, fraction)} ${symbol}`;
}

function sumAtoms(values: readonly string[]): string {
  return values.reduce((sum, value) => sum + BigInt(/^\d+$/.test(value) ? value : '0'), BigInt(0)).toString();
}

/** How long the reward inventory lasts at the average release per closed epoch so far (V0.4 p37: remaining inventory cycles). */
/** Epochs closed since T0 (the calendar's, not only those with activity), so an average per epoch is over all of them. */
function closedEpochs(ledger: PlatformLedger): number {
  const current = epochStatus(ledger).epochId;
  return current !== null ? Math.max(0, current - 1) : ledger.epochs.filter(epoch => epoch.status === 'closed').length;
}

/** Seats inside their minimum lock, and when the first of them unlocks; zero with the reason before stage 2. */
function maturing(unlocks: PlatformLedger['treasury']['unlocks']): Readonly<{ value: string; note: string }> {
  if (unlocks.status !== 'live') return { value: '0', note: 'No seat exists before the sale settles; the unlock curve appears with the first batch.' };
  const locked = BigInt(unlocks.lockedSeats);
  const pending = BigInt(unlocks.pendingSeats);
  const total = (locked + pending).toString();
  if (locked > BigInt(0) && unlocks.nextUnlock !== null) return { value: count(total), note: `Inside the minimum lock; the first batch unlocks ${formatUtc(unlocks.nextUnlock)}${pending > BigInt(0) ? `, and ${count(pending.toString())} more start their lock when opened` : ''}.` };
  if (pending > BigInt(0)) return { value: count(total), note: 'Waiting to be opened; the lock starts when a batch is opened.' };
  return { value: '0', note: 'No seat is inside its minimum lock now.' };
}

function inventoryRunway(balanceAtoms: string | null, releasedAtoms: string, closedEpochs: number): string {
  if (balanceAtoms === null) return 'Not read yet';
  const released = BigInt(releasedAtoms);
  if (released === BigInt(0) || closedEpochs === 0) return 'No release yet';
  const perEpoch = released / BigInt(closedEpochs);
  if (perEpoch === BigInt(0)) return 'No release yet';
  return `About ${(BigInt(balanceAtoms) / perEpoch).toLocaleString('en-US')} epochs of inventory at the average release per epoch so far`;
}

const count = (value: string) => formatAtoms(value, 0, 0);

/** One seat's share of the seats active now and of the cap scenario (V0.4 p37), as percentages; a dash without seats or a cap. */
function seatShare(active: string, cap: string | null): Readonly<{ current: string; atCap: string }> {
  const percent = (seats: string | null) => (seats && BigInt(seats) > BigInt(0) ? `${(100 / Number(seats)).toFixed(4)}%` : '—');
  return { current: percent(active), atCap: percent(cap) };
}

function asOf(ledger: PlatformLedger): string {
  if (!ledger.cursor) return 'No indexed block';
  const when = ledger.cursor.blockTimestamp ? ` · ${formatUtc(ledger.cursor.blockTimestamp)}` : '';
  return `Block ${ledger.cursor.blockNumber.toLocaleString('en-US')}${when}`;
}

function epochStatus(ledger: PlatformLedger): { epochId: number | null; label: string } {
  const open = ledger.epochs.find(epoch => epoch.status === 'open');
  const epochId = open ? open.epochId : ledger.currentEpoch;
  if (epochId === null) return { epochId: null, label: 'EPOCH CALENDAR NOT STARTED' };
  const endsAt = open ? open.endsAt : ledger.epoch ? String(ledger.epoch.t0 + epochId * ledger.epoch.length) : null;
  return { epochId, label: endsAt ? `EPOCH ${epochId} · CLOSES ${formatUtc(endsAt)}` : `EPOCH ${epochId}` };
}

export function overviewView(ledger: LedgerLike, symbols: Symbols) {
  const blocked = gate(ledger);
  const d = disclosuresFor(symbols.pot);
  if (blocked) return { state: blocked.state, message: blocked.message, simulated: Boolean(ledger.simulated), nav: PLATFORM_NAV, disclosures: [d[0], d[1]] } as const;
  const full = ledger as PlatformLedger;
  const unit = full.assets!.unit;
  const pot = full.assets!.pot;
  const status = epochStatus(full);
  const epochLabel = (epochId: number) => `Epoch ${epochId}`;
  return {
    state: 'ready' as const,
    simulated: Boolean(ledger.simulated),
    nav: PLATFORM_NAV,
    asOf: asOf(full),
    status,
    dapps: full.protocols.map(protocol => ({
      name: protocol.name,
      kind: protocol.kind === 'self-operated' ? 'Self-operated' : protocol.kind === 'partner' ? 'Partner' : 'Planned',
      contributionRate: protocol.contributionRateBps === null ? 'Not configured' : formatBps(protocol.contributionRateBps),
      thisEpoch: money(protocol.contributions.filter(row => row.epochId === status.epochId && row.asset === unit.address).reduce((sum, row) => sum + BigInt(row.amountAtoms), BigInt(0)).toString(), unit.decimals, unit.symbol),
      allTime: money(protocol.totalContributions.find(row => row.asset === unit.address)?.amountAtoms ?? '0', unit.decimals, unit.symbol),
      polConfirmed: money(protocol.polConfirmedAtoms, pot.decimals, pot.symbol),
      polClaimed: money(protocol.polClaimedAtoms, pot.decimals, pot.symbol),
      receiver: protocol.receiver,
      configVersion: protocol.configVersion,
    })),
    contributions: full.epochs.map(epoch => ({
      epoch: epochLabel(epoch.epochId),
      status: epoch.status,
      amount: money(epoch.contributions.find(row => row.asset === unit.address)?.amountAtoms ?? '0', unit.decimals, unit.symbol),
      events: epoch.contributions.reduce((sum, row) => sum + row.events, 0),
    })),
    costs: {
      rows: full.costs.map(line => ({ epoch: epochLabel(line.epochId), label: line.label, amount: money(line.amountAtoms, unit.decimals, unit.symbol) })),
      total: money(sumAtoms(full.costs.filter(line => line.asset === unit.address).map(line => line.amountAtoms)), unit.decimals, unit.symbol),
      note: full.costs.length ? 'Approved operating cost budgets are deducted before anything is allocated.' : 'No approved operating cost budget is recorded for stage 1: costs are zero until a budget is approved and published.',
    },
    capital: {
      rows: [...full.epochs].reverse().map(epoch => ({
        epoch: epochLabel(epoch.epochId),
        fNew: money(epoch.ledger.fNewAtoms, unit.decimals, unit.symbol),
        fAvailable: money(epoch.ledger.fAvailableAtoms, unit.decimals, unit.symbol),
        retained: money(epoch.ledger.budgets.retainedAtoms, unit.decimals, unit.symbol),
        buyback: money(epoch.ledger.budgets.buybackAtoms, unit.decimals, unit.symbol),
        pol: money(epoch.ledger.budgets.polAtoms, unit.decimals, unit.symbol),
        growth: money(epoch.ledger.budgets.growthAtoms, unit.decimals, unit.symbol),
        partner: money(epoch.ledger.budgets.partnerAtoms, unit.decimals, unit.symbol),
        unallocated: money(epoch.ledger.unallocatedAtoms, unit.decimals, unit.symbol),
      })),
      total: {
        fAvailable: money(sumAtoms(full.epochs.map(epoch => epoch.ledger.fAvailableAtoms)), unit.decimals, unit.symbol),
        unallocated: money(sumAtoms(full.epochs.map(epoch => epoch.ledger.unallocatedAtoms)), unit.decimals, unit.symbol),
      },
      note: full.epochs.some(epoch => Object.values(epoch.ledger.policy).some(Boolean))
        ? 'Budgets follow the published allocation policy.'
        : 'Allocation policy percentages are not frozen yet: every budget shows as zero and F_available is carried unallocated.',
    },
    outcomes: {
      rootsConfirmed: full.roots.filter(root => root.status === 'confirmed').length,
      polConfirmed: money(full.roots.filter(root => root.status === 'confirmed').reduce((sum, root) => sum + BigInt(root.totalAtoms), BigInt(0)).toString(), pot.decimals, pot.symbol),
      polClaimed: money(full.roots.reduce((sum, root) => sum + BigInt(root.claimedAtoms), BigInt(0)).toString(), pot.decimals, pot.symbol),
      claims: full.roots.reduce((sum, root) => sum + root.claims, 0),
    },
    rollpotSource: PLAY_SOURCE_LABEL(symbols.play),
    polSource: POL_SOURCE_LABEL(symbols.pot),
    disclosures: [d[0], d[1]],
  };
}

export function treasuryView(ledger: LedgerLike, symbols: Symbols) {
  const blocked = gate(ledger);
  const d = disclosuresFor(symbols.pot);
  if (blocked) return { state: blocked.state, message: blocked.message, simulated: Boolean(ledger.simulated), nav: PLATFORM_NAV, disclosures: [d[1], d[2]] } as const;
  const full = ledger as PlatformLedger;
  const unit = full.assets!.unit;
  const pot = { decimals: full.assets!.pot.decimals, symbol: symbols.pot };
  const t = full.treasury;
  const stage2Live = t.seats.cap !== null;
  const potWhole = (atoms: string | null) => (atoms === null ? 'Not read yet' : money(atoms, pot.decimals, pot.symbol, 0));
  const assets = new Map<string, { asset: string; recorded: string; withdrawn: string; balance: string }>();
  const ensure = (row: { asset: string; symbol: string; decimals: number }) => {
    const existing = assets.get(row.asset);
    if (existing) return existing;
    const created = { asset: row.symbol, recorded: money('0', row.decimals, row.symbol), withdrawn: money('0', row.decimals, row.symbol), balance: money('0', row.decimals, row.symbol) };
    assets.set(row.asset, created);
    return created;
  };
  for (const row of t.recordedRevenue) ensure(row).recorded = money(row.amountAtoms, row.decimals, row.symbol);
  for (const row of t.withdrawals) ensure(row).withdrawn = money(row.amountAtoms, row.decimals, row.symbol);
  for (const row of t.balances) ensure(row).balance = money(row.amountAtoms, row.decimals, row.symbol);
  // The unit asset first: the page's headline cell shows the first row under the unit's symbol.
  const netAssets = [...assets.entries()].sort((a, b) => Number(b[0] === unit.address) - Number(a[0] === unit.address) || a[0].localeCompare(b[0])).map(([, row]) => row);
  const inventory = t.saleInventoryAtoms !== undefined && BigInt(t.saleInventoryAtoms) > BigInt(0) ? ` The reserve also holds ${potWhole(t.saleInventoryAtoms)} of the sale line nobody has bought yet.` : '';
  return {
    state: 'ready' as const,
    simulated: Boolean(ledger.simulated),
    nav: PLATFORM_NAV,
    asOf: asOf(full),
    snapshotBlock: t.snapshotBlock,
    netAssets,
    // With the seat contracts read live (stage 2), the figures come from the chain; before that they are zero and say why.
    principal: stage2Live
      ? { value: potWhole(t.lockedPrincipalAtoms), note: 'Seat principal held by the seat vault; it comes back as the same number of POT after the lock and the cooldown.' }
      : { value: potWhole('0'), note: 'Opens with stage 2: no locked seat principal exists before the founding sale.' },
    unclaimedSale: stage2Live
      ? { value: potWhole(t.unclaimedSaleAtoms), note: `Settled in the sale and not claimed yet; it waits in the sale reserve.${inventory}` }
      : { value: potWhole('0'), note: 'Opens with stage 2: nothing has been sold, so nothing is unclaimed.' },
    principalWithdrawnNote: stage2Live ? 'Returned to Houses after the lock and the cooldown.' : 'Returned to Houses after the lock and the cooldown; none before the sale settles.',
    maturing: maturing(t.unlocks),
    payables: money(t.payablesAtoms, pot.decimals, pot.symbol),
    buyback: [
      { label: 'Burned for good', value: potWhole(t.buyback.burnedAtoms) },
      { label: 'Restocked to the reward reserve', value: potWhole(t.buyback.restockedAtoms) },
      { label: 'Paired into protocol-owned liquidity', value: potWhole(t.buyback.pooledAtoms) },
      { label: 'Delivered to partner distributions', value: potWhole(t.buyback.deliveredAtoms) },
    ],
    buybackNote: 'Buybacks start with stage 3 and are listed by destination, never merged into one figure.',
    seats: {
      counters: [
        { label: 'Active seats', value: count(t.seats.active), note: 'Seats that count for weight now.' },
        { label: 'Ever issued', value: count(t.seats.everIssued), note: 'Never falls: a closed seat stays counted.' },
        { label: 'Sold, unclaimed', value: count(t.seats.unclaimed), note: 'Settled in the sale, not yet claimed.' },
        { label: 'Reserved, open', value: count(t.seats.reservedOpen), note: 'Sale reservations not yet settled.' },
        { label: 'Remaining under the cap', value: t.seats.remaining === null ? '—' : count(t.seats.remaining), note: t.seats.cap === null ? 'The cap is not frozen yet.' : `Of ${count(t.seats.cap)} seats, ever.` },
        { label: 'Closed', value: count(t.seats.closed), note: 'Principal withdrawn; the issued count keeps them.' },
      ],
      cap: t.seats.cap === null ? 'Not frozen' : count(t.seats.cap),
      share: seatShare(t.seats.active, t.seats.cap),
      note: 'One seat against the seats active now and against the cap; both need active seats and a frozen cap.',
    },
    principalWithdrawn: potWhole(t.principalWithdrawnAtoms),
    restricted: t.restrictedExternal.length ? t.restrictedExternal.map(row => money(row.amountAtoms, row.decimals, row.symbol)).join(' · ') : 'None',
    supply: t.supply ? {
      complete: potWhole(t.supply.completeSupplyAtoms),
      total: potWhole(t.supply.totalSupplyAtoms),
      committed: potWhole(t.supply.committedNotMintedAtoms),
      max: potWhole(t.supply.maxSupplyEffectiveAtoms),
    } : null,
    reserve: {
      balance: potWhole(t.rewardReserve.balanceAtoms),
      released: potWhole(t.rewardReserve.releasedAtoms),
      runway: inventoryRunway(t.rewardReserve.balanceAtoms, t.rewardReserve.releasedAtoms, closedEpochs(full)),
    },
    monthly: t.monthly ? {
      month: `Month ${t.monthly.monthId}`,
      committed: potWhole(t.monthly.committedAtoms),
      cap: potWhole(t.monthly.capAtoms),
      capPending: t.monthly.capPending,
      used: t.monthly.usedBps === null ? 'No cap set' : formatBps(t.monthly.usedBps),
    } : null,
    buckets: t.buckets.map(bucket => ({ name: bucket.name, budget: potWhole(bucket.budgetAtoms), committed: potWhole(bucket.committedAtoms) })),
    ledger: {
      rows: full.epochs.map(epoch => ({
        epoch: `Epoch ${epoch.epochId}`,
        contributions: money(epoch.ledger.contributionsAtoms, unit.decimals, unit.symbol),
        realized: money(epoch.ledger.realizedNetAtoms, unit.decimals, unit.symbol),
        costs: money(epoch.ledger.costsAtoms, unit.decimals, unit.symbol),
        unrecoveredLoss: money(epoch.ledger.unrecoveredLossAtoms, unit.decimals, unit.symbol),
        reserveTopUp: money(epoch.ledger.reserveTopUpAtoms, unit.decimals, unit.symbol),
        approvedRetained: money(epoch.ledger.approvedRetainedAtoms, unit.decimals, unit.symbol),
        fNew: money(epoch.ledger.fNewAtoms, unit.decimals, unit.symbol),
        fAvailable: money(epoch.ledger.fAvailableAtoms, unit.decimals, unit.symbol),
        retained: money(epoch.ledger.budgets.retainedAtoms, unit.decimals, unit.symbol),
        buyback: money(epoch.ledger.budgets.buybackAtoms, unit.decimals, unit.symbol),
        pol: money(epoch.ledger.budgets.polAtoms, unit.decimals, unit.symbol),
        growth: money(epoch.ledger.budgets.growthAtoms, unit.decimals, unit.symbol),
        partner: money(epoch.ledger.budgets.partnerAtoms, unit.decimals, unit.symbol),
        unallocated: money(epoch.ledger.unallocatedAtoms, unit.decimals, unit.symbol),
      })),
      note: 'F_available = max(0, C + R + H - O - L_loss - Q_buffer). Stage 1 records C from contributions and O from approved budgets; R, L_loss, Q_buffer and H are zero until strategies, reserves and retained earnings exist.',
    },
    unlocks: { note: stage2Live ? maturing(t.unlocks).note : 'No locked positions before stage 2; the unlock curve appears with the founding sale.' },
    disclosures: [d[1], d[2]],
  };
}

export function distributionsView(ledger: LedgerLike, symbols: Symbols) {
  const blocked = gate(ledger);
  const d = disclosuresFor(symbols.pot);
  const tabs = [
    { id: 'partner', label: 'Partner distributions', open: false, note: 'Opens with stage 3 (partner operations): budgets are funded before they are confirmed, then claimed.' },
    { id: 'launch', label: 'Launch subsidy', open: false, note: 'Opens with stage 2 (seat launch subsidies), shown apart from operating distributions.' },
    { id: 'pol', label: 'PoL rewards', open: true, note: '' },
  ] as const;
  if (blocked) return { state: blocked.state, message: blocked.message, simulated: Boolean(ledger.simulated), nav: PLATFORM_NAV, tabs, disclosures: [d[1], d[3]] } as const;
  const full = ledger as PlatformLedger;
  const pot = full.assets!.pot;
  return {
    state: 'ready' as const,
    simulated: Boolean(ledger.simulated),
    nav: PLATFORM_NAV,
    asOf: asOf(full),
    tabs,
    pol: {
      source: POL_SOURCE_LABEL(symbols.pot),
      chainId: full.chainId,
      distributor: full.addresses?.distributor ?? null,
      potSymbol: pot.symbol,
      potDecimals: pot.decimals,
      roots: full.roots.map(root => ({
        rootId: root.rootId,
        epoch: `Epoch ${root.epochId}`,
        bucket: root.bucket === 'LaunchApp' ? 'Launch fill' : 'PoL reward',
        status: root.status === 'confirmed' ? 'Confirmed' : root.status === 'voided' ? 'Voided' : 'In review',
        total: money(root.totalAtoms, pot.decimals, pot.symbol),
        funded: money(root.fundedAtoms, pot.decimals, pot.symbol),
        claimed: money(root.claimedAtoms, pot.decimals, pot.symbol),
        challengeDeadline: formatUtc(root.challengeDeadline),
      })),
    },
    disclosures: [d[1], d[3]],
  };
}

// ---- Vault additions: epoch progress, chart series and meter fractions (geometry only; every displayed figure stays a string) ----

export type EpochProgress = Readonly<{ label: string; epochId: number | null; day: number | null; days: number | null; fraction: number; closesAt: string | null; toClose: string | null; asOfBlock: string | null }>;

function atomsToNumber(atoms: string, decimals: number): number {
  const text = /^-?\d+$/.test(atoms) ? atoms : '0';
  const negative = text.startsWith('-');
  const digits = (negative ? text.slice(1) : text).padStart(decimals + 1, '0');
  const value = Number(`${digits.slice(0, digits.length - decimals)}.${digits.slice(digits.length - decimals)}`);
  return negative ? -value : value;
}

function fraction(numerator: string, denominator: string): number {
  const num = BigInt(/^\d+$/.test(numerator) ? numerator : '0');
  const den = BigInt(/^\d+$/.test(denominator) ? denominator : '0');
  if (den === BigInt(0)) return 0;
  return Number((num * BigInt(10000)) / den) / 10000;
}

function shortUtcDate(seconds: number): string {
  const date = new Date(seconds * 1000);
  return `${date.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Where the open epoch stands, measured at the last indexed block (never at the wall clock). */
export function epochProgress(ledger: LedgerLike): EpochProgress {
  const none: EpochProgress = { label: 'EPOCH CALENDAR NOT STARTED', epochId: null, day: null, days: null, fraction: 0, closesAt: null, toClose: null, asOfBlock: null };
  if (gate(ledger) || !ledger.epoch || !ledger.cursor) return none;
  const full = ledger as PlatformLedger;
  const status = epochStatus(full);
  if (status.epochId === null) return none;
  const now = Number(full.cursor?.blockTimestamp ?? NaN);
  const start = full.epoch!.t0 + (status.epochId - 1) * full.epoch!.length;
  const end = start + full.epoch!.length;
  const days = Math.max(1, Math.round(full.epoch!.length / 86400));
  const asOfBlock = full.cursor ? full.cursor.blockNumber.toLocaleString('en-US') : null;
  if (!Number.isFinite(now)) return { ...none, label: status.label, epochId: status.epochId, days, closesAt: formatUtc(end), asOfBlock };
  const elapsed = Math.min(Math.max(now - start, 0), full.epoch!.length);
  const day = Math.min(days, Math.floor(elapsed / 86400) + 1);
  const remaining = Math.max(0, end - now);
  const toClose = `${Math.floor(remaining / 86400)}d ${Math.floor((remaining % 86400) / 3600)}h ${Math.floor((remaining % 3600) / 60)}m`;
  return { label: status.label, epochId: status.epochId, day, days, fraction: elapsed / full.epoch!.length, closesAt: formatUtc(end), toClose, asOfBlock };
}

/** An index older than this has stopped following the chain: the pages stop calling their figures live. */
export const STALE_AFTER_SECONDS = 3600;

/**
 * The top-bar chip for a page read from the indexed ledger: "Epoch N · Live" while the index follows the chain, and
 * the time of the last indexed block once it has fallen more than an hour behind, so a stalled indexer never reads as live.
 */
export function ledgerChip(ledger: LedgerLike, nowSeconds: number): Readonly<{ text: string; live: boolean }> | null {
  if (gate(ledger)) return null;
  const full = ledger as PlatformLedger;
  const readAt = Number(full.cursor?.blockTimestamp ?? NaN);
  const epochId = epochStatus(full).epochId;
  if (Number.isFinite(readAt) && nowSeconds - readAt > STALE_AFTER_SECONDS) return { text: `Index behind · last block ${formatUtc(readAt)}`, live: false };
  return epochId === null ? { text: 'No epoch', live: true } : { text: `Epoch ${epochId} · Live`, live: true };
}

/** The chip as of this request: a server page renders once per request, so "now" is the request's time. */
export function ledgerChipNow(ledger: LedgerLike): Readonly<{ text: string; live: boolean }> | null {
  return ledgerChip(ledger, Math.floor(Date.now() / 1000));
}

/** The per-epoch charts show the most recent epochs only: a column per epoch stops being readable past about a dozen. */
export const CHART_EPOCHS = 12;

export type OverviewCharts = Readonly<{
  /** Every epoch since T0; the column chart and the sparkline draw the last CHART_EPOCHS of them. */
  columns: readonly Readonly<{ label: string; value: number; display: string; partial?: boolean; tip: string }>[];
  trend: Readonly<{ points: readonly Readonly<{ x: number; value: number; label: string; display: string }>[]; marks: readonly Readonly<{ x: number; text: string; anchor?: 'start' | 'middle' | 'end' }>[] }>;
  epochValues: readonly number[];
}>;

/** Contributions per epoch and the cumulative curve, at epoch resolution, in the unit asset. */
export function overviewCharts(ledger: LedgerLike): OverviewCharts {
  const empty: OverviewCharts = { columns: [], trend: { points: [], marks: [] }, epochValues: [] };
  if (gate(ledger)) return empty;
  const full = ledger as PlatformLedger;
  const unit = full.assets!.unit;
  const status = epochStatus(full);
  const byEpoch = new Map<number, { amount: string; events: number }>();
  for (const epoch of full.epochs) byEpoch.set(epoch.epochId, { amount: epoch.contributions.find(row => row.asset === unit.address)?.amountAtoms ?? '0', events: epoch.contributions.reduce((sum, row) => sum + row.events, 0) });
  const last = Math.max(status.epochId ?? 0, ...byEpoch.keys());
  const columns = [] as { label: string; value: number; display: string; partial?: boolean; tip: string }[];
  const epochValues = [] as number[];
  for (let epochId = 1; epochId <= last; epochId++) {
    const cell = byEpoch.get(epochId) ?? { amount: '0', events: 0 };
    const partial = epochId === status.epochId;
    const value = atomsToNumber(cell.amount, unit.decimals);
    const display = `${formatAtoms(cell.amount, unit.decimals)} ${unit.symbol}`;
    const window = full.epoch ? `${shortUtcDate(full.epoch.t0 + (epochId - 1) * full.epoch.length)} – ${shortUtcDate(full.epoch.t0 + epochId * full.epoch.length)}` : '';
    columns.push({ label: `Epoch ${epochId}`, value, display, partial, tip: `${display}${partial ? ' to date' : ''} · Epoch ${epochId}${window ? ` · ${window}` : ''} · ${cell.events} transfer${cell.events === 1 ? '' : 's'}` });
    epochValues.push(value);
  }
  const t0 = full.epoch?.t0 ?? 0;
  const now = Number(full.cursor?.blockTimestamp ?? NaN);
  const span = Number.isFinite(now) && now > t0 ? now - t0 : Math.max(1, last * (full.epoch?.length ?? 1));
  const points = [] as { x: number; value: number; label: string; display: string }[];
  let running = BigInt(0);
  points.push({ x: 0, value: 0, label: `T0 · ${shortUtcDate(t0)}`, display: `${formatAtoms('0', unit.decimals)} ${unit.symbol}` });
  for (let epochId = 1; epochId <= last; epochId++) {
    const cell = byEpoch.get(epochId);
    if (!cell || epochId === status.epochId) continue;
    running += BigInt(cell.amount);
    const end = t0 + epochId * (full.epoch?.length ?? 0);
    points.push({ x: Math.min(1, (end - t0) / span), value: atomsToNumber(running.toString(), unit.decimals), label: `Epoch ${epochId} closed · ${shortUtcDate(end)}`, display: `${formatAtoms(running.toString(), unit.decimals)} ${unit.symbol}` });
  }
  if (status.epochId !== null) {
    const open = byEpoch.get(status.epochId);
    if (open) running += BigInt(open.amount);
    points.push({ x: 1, value: atomsToNumber(running.toString(), unit.decimals), label: `As of block ${full.cursor?.blockNumber ?? '—'}${Number.isFinite(now) ? ` · ${shortUtcDate(now)}` : ''}`, display: `${formatAtoms(running.toString(), unit.decimals)} ${unit.symbol}` });
  }
  // Axis marks at the start of epochs, thinned to at most five after T0 so the labels never run into each other.
  const marks: { x: number; text: string; anchor?: 'start' | 'middle' | 'end' }[] = [{ x: 0, text: `T0 · ${shortUtcDate(t0)}`, anchor: 'start' }];
  const stride = Math.max(1, Math.ceil((last - 1) / 5));
  for (let epochId = last; epochId >= 2; epochId -= stride) marks.splice(1, 0, { x: Math.min(1, ((epochId - 1) * (full.epoch?.length ?? 0)) / span), text: `Epoch ${epochId}`, anchor: 'middle' as const });
  // A mark too close to T0's label ("T0 · 23 Sep 2026", about a quarter of the axis) would run into it.
  if (marks.length > 1 && marks[1].x < 0.26) marks.splice(1, 1);
  if (marks.length > 1) marks[marks.length - 1] = { ...marks[marks.length - 1], anchor: 'end' as const };
  return { columns, trend: { points, marks }, epochValues: epochValues.slice(-CHART_EPOCHS) };
}

export type LedgerMeters = Readonly<{ claimRate: number; reserveReleased: number; reserveReserved: number; supplyOfMax: number; monthlyUsed: number; buckets: readonly Readonly<{ name: string; used: number }>[]; epochShare: number; allocated: number }>;

/** Ratios for the meters, each against the limit its cell names. */
export function ledgerMeters(ledger: LedgerLike): LedgerMeters {
  const none: LedgerMeters = { claimRate: 0, reserveReleased: 0, reserveReserved: 0, supplyOfMax: 0, monthlyUsed: 0, buckets: [], epochShare: 0, allocated: 0 };
  if (gate(ledger)) return none;
  const full = ledger as PlatformLedger;
  const confirmed = full.roots.filter(root => root.status === 'confirmed');
  const confirmedTotal = confirmed.reduce((sum, root) => sum + BigInt(root.totalAtoms), BigInt(0)).toString();
  const claimed = full.roots.reduce((sum, root) => sum + BigInt(root.claimedAtoms), BigInt(0)).toString();
  const reserved = full.roots.filter(root => root.status === 'proposed').reduce((sum, root) => sum + BigInt(root.totalAtoms), BigInt(0)).toString();
  const t = full.treasury;
  const inventory = t.rewardReserve.balanceAtoms === null ? '0' : (BigInt(t.rewardReserve.balanceAtoms) + BigInt(t.rewardReserve.releasedAtoms)).toString();
  const unit = full.assets!.unit.address;
  const open = full.epochs.find(epoch => epoch.status === 'open');
  const all = full.epochs.reduce((sum, epoch) => sum + BigInt(epoch.contributions.find(row => row.asset === unit)?.amountAtoms ?? '0'), BigInt(0)).toString();
  const fAvailableAll = sumAtoms(full.epochs.map(epoch => epoch.ledger.fAvailableAtoms));
  const unallocatedAll = sumAtoms(full.epochs.map(epoch => epoch.ledger.unallocatedAtoms));
  return {
    claimRate: fraction(claimed, confirmedTotal),
    reserveReleased: fraction(t.rewardReserve.releasedAtoms, inventory),
    reserveReserved: fraction(reserved, inventory),
    supplyOfMax: t.supply ? fraction(t.supply.completeSupplyAtoms, t.supply.maxSupplyEffectiveAtoms) : 0,
    monthlyUsed: t.monthly ? fraction(t.monthly.committedAtoms, t.monthly.capAtoms) : 0,
    buckets: t.buckets.map(bucket => ({ name: bucket.name, used: fraction(bucket.committedAtoms, bucket.budgetAtoms) })),
    epochShare: open ? fraction(open.contributions.find(row => row.asset === unit)?.amountAtoms ?? '0', all) : 0,
    allocated: fraction((BigInt(fAvailableAll) - BigInt(unallocatedAll)).toString(), fAvailableAll),
  };
}
