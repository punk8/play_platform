/**
 * Illustrative figures for the stages that have no contracts yet (founding sale, Houses, growth rounds, buybacks,
 * unlocks). Frozen values come from the decided genesis table (plan A, 2026-09-18); everything else is a draft
 * parameter of the K0-2 simulator or a placeholder; the pages show them the way the launched pages will look.
 */
import { formatAtoms } from './format';

const whole = (value: number, symbol: string) => (symbol ? `${formatAtoms(String(value), 0, 0)} ${symbol}` : formatAtoms(String(value), 0, 0));
const eth = (milli: number) => `${formatAtoms(String(milli), 3, 2)} ETH`;
const unit = (value: number, symbol: string) => `${formatAtoms(String(value), 0, 2)} ${symbol}`;

export const SIMULATED_SALE = Object.freeze({
  // Frozen by D-K2 plan A: 1,500 genesis seats backed by 1,500,000 POT (1,000 POT per seat).
  genesisSeats: 1500, potPerSeat: 1000, seatCap: 5000,
  // Draft parameters (D-K4, D-K5, D-K6 open): price, lock, cooldown, use of funds.
  seatPriceEthMilli: 300, lockDays: 180, cooldownDays: 30,
  useOfFunds: [
    { label: 'Protocol-owned liquidity', bps: 3300 }, { label: 'Reserve', bps: 3400 }, { label: 'Build', bps: 2300 }, { label: 'Growth', bps: 1000 },
  ],
  // Made-up progress of a sale in flight.
  seatsReserved: 1180, ethRaisedMilli: 354_000, softFloorSeats: 600,
} as const);

/**
 * The founding sale as the page shows it. `inFlight` adds the preview of a sale in progress (reservations, ETH
 * raised, amounts per destination); otherwise the sale is not open and only the decided and draft terms show.
 */
export function simulatedFoundingView(pot: string, inFlight = true) {
  const s = SIMULATED_SALE;
  const reserved = inFlight ? s.seatsReserved : 0;
  const raisedMilli = inFlight ? s.ethRaisedMilli : 0;
  const remaining = s.genesisSeats - reserved;
  return {
    status: inFlight ? 'STAGE 2 · SALE OPEN · TERMS NOT FROZEN' : 'STAGE 2 · NOT OPEN',
    inFlight,
    reserved,
    stats: [
      { label: 'Cost per seat', value: eth(s.seatPriceEthMilli), note: `Draft price. ${whole(s.potPerSeat, pot)} of principal per seat, returned as the same number of ${pot}.` },
      { label: 'Genesis seats', value: whole(s.genesisSeats, ''), note: `Backed by ${whole(s.genesisSeats * s.potPerSeat, pot)} reserved in the genesis table (frozen).` },
      inFlight
        ? { label: 'Reserved so far', value: `${whole(reserved, '')} / ${whole(s.genesisSeats, '')}`, note: `${whole(remaining, '')} seats remain.` }
        : { label: 'Reserved so far', value: `0 / ${whole(s.genesisSeats, '')}`, note: 'The sale has not opened; nothing is reserved.' },
      inFlight
        ? { label: 'ETH raised', value: eth(raisedMilli), note: `Soft floor ${whole(s.softFloorSeats, '')} seats; below it every reservation is refunded in full.` }
        : { label: 'Soft floor', value: `${whole(s.softFloorSeats, '')} seats`, note: 'Below it every reservation is refunded in full.' },
    ],
    // V0.4 p37: the ETH cost, the POT per seat, K / L / cooldown, the quotas, the use of funds, the refund and activation conditions.
    terms: [
      { term: 'Genesis seats', value: `${whole(s.genesisSeats, '')} seats at ${whole(s.potPerSeat, pot)} each: the working assumption behind the frozen ${whole(s.genesisSeats * s.potPerSeat, pot)} sale reserve`, state: 'Draft' },
      { term: 'Lock period', value: `${s.lockDays} days from activation`, state: 'Draft' },
      { term: 'Exit cooldown', value: `${s.cooldownDays} days after the exit request`, state: 'Draft' },
      { term: 'Seat cap and later quota', value: `${whole(s.seatCap, '')} seats in total: ${whole(s.genesisSeats, '')} at genesis, ${whole(s.seatCap - s.genesisSeats, '')} later at the price of the day`, state: 'Draft' },
      { term: 'Per-entity limit and eligibility', value: 'Not decided; the cap per entity and the whitelist rules are published with the terms', state: 'Draft' },
      { term: 'Activation', value: 'All genesis seats activate together at T0; a late claim activates in the next epoch', state: 'Decided' },
      { term: 'Refund', value: `Every reservation is refunded in full if fewer than ${whole(s.softFloorSeats, '')} seats are reserved or the sale is not settled by its deadline`, state: 'Draft' },
      { term: 'Effective sale price', value: `${eth(s.seatPriceEthMilli)} per ${whole(s.potPerSeat, pot)}`, state: 'Draft' },
      { term: 'Initial pool price', value: `Equal to the effective sale price at settlement (${whole(500_000, pot)} of pool ${pot}, frozen)`, state: 'Frozen' },
    ],
    useOfFunds: s.useOfFunds.map(row => ({ label: row.label, share: `${(row.bps / 100).toFixed(2)}%`, bps: row.bps, amount: inFlight ? eth(Math.floor(raisedMilli * row.bps / 10000)) : '—' })),
    timeline: [
      { step: 'Terms published', when: 'Before the sale opens', state: 'pending' },
      { step: 'Sale window', when: '14 days', state: 'pending' },
      { step: 'Settlement', when: 'Pool created and principal escrowed in one transaction', state: 'pending' },
      { step: 'Activation (T0)', when: 'Epoch calendar starts', state: 'pending' },
    ],
  };
}

export const SIMULATED_HOUSE = Object.freeze({
  charter: 'Founding Charter #0042', seats: 5, potPerSeat: 1000, activationEpoch: 1, lockDays: 180, cooldownDays: 30, epochDays: 30, currentEpoch: 4,
  history: [
    { epoch: 1, seatTime: 5, weightShare: 33, distribution: 0 }, { epoch: 2, seatTime: 5, weightShare: 33, distribution: 0 }, { epoch: 3, seatTime: 5, weightShare: 33, distribution: 0 },
  ],
} as const);

export function simulatedHouseView(pot: string, unitSymbol: string) {
  const h = SIMULATED_HOUSE;
  const withdrawableEpoch = Math.floor((h.activationEpoch * h.epochDays + h.lockDays + h.cooldownDays) / h.epochDays);
  const principal = h.seats * h.potPerSeat;
  return {
    status: 'STAGE 2 · FOUNDING HOUSE',
    charter: h.charter,
    stats: [
      { label: 'Seats', value: whole(h.seats, ''), note: 'One batch, activated together at T0.' },
      { label: 'Locked principal', value: whole(principal, pot), note: `Returned as ${whole(principal, pot)} after the lock and the cooldown, never as ETH.` },
      { label: 'Activated', value: `Epoch ${h.activationEpoch}`, note: `Lock ${h.lockDays} days, cooldown ${h.cooldownDays} days.` },
      { label: 'Withdrawable from', value: `Epoch ${withdrawableEpoch}`, note: 'Every genesis seat matures in the same epoch: the sell pressure of that epoch is disclosed on the Treasury page.' },
      { label: 'Effective seat time', value: `${whole(h.seats * (h.currentEpoch - h.activationEpoch), '')} seat-epochs`, note: 'Finalized at each epoch close; this is the voting weight.' },
      { label: 'Share of seat time', value: `${(h.history[0].weightShare / 100).toFixed(2)}%`, note: 'Of all active seats.' },
    ],
    history: h.history.map(row => ({ epoch: `Epoch ${row.epoch}`, seatTime: `${row.seatTime} seat-epochs`, share: `${(row.weightShare / 100).toFixed(2)}%`, distribution: `${unit(row.distribution, unitSymbol)} (no surplus)` })),
    actions: ['Open seats', 'Request exit', 'Withdraw principal'],
  };
}

export const SIMULATED_ROUND = Object.freeze({
  round: 1, budgetUnits: 25_000, votesCast: 4_120, votesTotal: 7_500, houseVotes: 15,
  projects: [
    { name: 'Trivia League', kind: 'partner', budgetUnits: 12_000, contributionRateBps: 1200, milestones: 3, paid: 1, votes: 2_310, related: 'No related party' },
    { name: 'Prediction Cards', kind: 'partner', budgetUnits: 8_000, contributionRateBps: 1500, milestones: 2, paid: 0, votes: 1_810, related: 'One Charter holder is an advisor (disclosed, abstains)' },
  ],
} as const);

export function simulatedSupportView(unitSymbol: string) {
  const r = SIMULATED_ROUND;
  const granted = r.projects.reduce((sum, project) => sum + project.budgetUnits, 0);
  return {
    status: 'STAGE 3 · GROWTH ROUND 1',
    stats: [
      { label: 'Growth budget', value: unit(r.budgetUnits, unitSymbol), note: 'The growth share of F_available.' },
      { label: 'Granted', value: unit(granted, unitSymbol), note: `${unit(r.budgetUnits - granted, unitSymbol)} carried to the next round.` },
      { label: 'Votes cast', value: `${whole(r.votesCast, '')} / ${whole(r.votesTotal, '')}`, note: 'Finalized seat time; the quorum rule is not decided yet.' },
      { label: 'Your House', value: `${whole(r.houseVotes, '')} votes`, note: 'Your House, 5 seats over 3 epochs.' },
    ],
    projects: r.projects.map(project => ({
      name: project.name, kind: project.kind === 'partner' ? 'Partner' : 'Self-operated', budget: unit(project.budgetUnits, unitSymbol),
      contributionRate: `${(project.contributionRateBps / 100).toFixed(2)}%`, milestones: `${project.paid} of ${project.milestones} paid`, votes: whole(project.votes, ''), related: project.related,
      outcome: project.budgetUnits > 0 ? 'Granted' : 'Not funded',
    })),
    rules: ['Grants are paid by milestone through escrow, never up front.', 'A project with a related Charter holder is disclosed and that holder abstains.', 'An unspent budget is carried to the next round, not distributed.'],
  };
}

export const SIMULATED_TREASURY = Object.freeze({
  lockedSeats: 1180, potPerSeat: 1000, unsoldSeats: 320, burned: 12_500, restocked: 7_500, pooled: 5_000, maturityEpoch: 8, poolPot: 500_000,
} as const);

export function simulatedTreasuryPreview(pot: string) {
  const t = SIMULATED_TREASURY;
  const locked = t.lockedSeats * t.potPerSeat;
  const cap = SIMULATED_SALE.seatCap;
  return {
    stats: [
      { label: 'Locked principal', value: whole(locked, pot), note: `${whole(t.lockedSeats, '')} seats; not an asset of the treasury.` },
      { label: 'Unsold sale reserve', value: whole(t.unsoldSeats * t.potPerSeat, pot), note: 'Returns to the protocol inventory when the sale closes.' },
      { label: 'Principal withdrawn', value: whole(0, pot), note: 'No seat has matured yet.' },
      { label: 'Seats maturing', value: `${whole(t.lockedSeats, '')} · Epoch ${t.maturityEpoch}`, note: 'Every genesis seat matures in the same epoch.' },
    ],
    buyback: [
      { label: 'Burned for good', value: whole(t.burned, pot) },
      { label: 'Restocked to the reward reserve', value: whole(t.restocked, pot) },
      { label: 'Paired into protocol-owned liquidity', value: whole(t.pooled, pot) },
      { label: 'Delivered to partner distributions', value: whole(0, pot) },
    ],
    seats: {
      counters: [
        { label: 'Active seats', value: whole(t.lockedSeats, ''), note: 'Seats that count for weight now.' },
        { label: 'Ever issued', value: whole(t.lockedSeats, ''), note: 'Never falls: a closed seat stays counted.' },
        { label: 'Sold, unclaimed', value: '0', note: 'Every settled seat has been claimed.' },
        { label: 'Reserved, open', value: '0', note: 'The sale has settled; nothing is reserved.' },
        { label: 'Remaining under the cap', value: whole(cap - t.lockedSeats, ''), note: `Of ${whole(cap, '')} seats, ever.` },
        { label: 'Closed', value: '0', note: 'Principal withdrawn; the issued count keeps them.' },
      ],
      cap: whole(cap, ''),
      share: { current: `${(100 / t.lockedSeats).toFixed(4)}%`, atCap: `${(100 / cap).toFixed(4)}%` },
      note: 'One seat against the seats active now and against the cap.',
    },
    principalWithdrawn: whole(0, pot),
    unlocks: [
      { epoch: `Epoch ${t.maturityEpoch}`, seats: whole(t.lockedSeats, ''), pot: whole(locked, pot), share: `${(locked / t.poolPot * 100).toFixed(2)}% of the pool ${pot}` },
      { epoch: `Epoch ${t.maturityEpoch + 1}`, seats: '0', pot: whole(0, pot), share: '0.00%' },
    ],
    unlockNote: `Every genesis seat activates at T0 and matures together after the lock and the cooldown. If half of them exit with no new buyers, the pool price would fall steeply; the mitigation (an exit quota, a longer cooldown or a larger pool) is a pending decision on the sale terms and the capital-use policy.`,
  };
}

export function simulatedDistributionPreviews(pot: string, unitSymbol: string) {
  return {
    partner: {
      note: 'Partner distributions are funded before they are confirmed, then claimed by House.',
      rows: [
        { epoch: 'Epoch 2', root: 'P-2', budget: unit(4_500, unitSymbol), perSeat: unit(3, unitSymbol), status: 'Funded, claimable' },
        { epoch: 'Epoch 3', root: 'P-3', budget: unit(2_700, unitSymbol), perSeat: unit(2, unitSymbol), status: 'In review' },
      ],
    },
    launch: {
      note: 'Seat launch subsidies are shown apart from operating distributions and paid from the Launch bucket.',
      rows: [
        { epoch: 'Epoch 1', root: 'L-1', budget: whole(20_000, pot), perSeat: whole(16, pot), status: 'Confirmed, 91% claimed' },
        { epoch: 'Epoch 2', root: 'L-2', budget: whole(20_000, pot), perSeat: whole(16, pot), status: 'Confirmed, 64% claimed' },
      ],
    },
  };
}
