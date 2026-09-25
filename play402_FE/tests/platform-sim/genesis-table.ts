/**
 * K0-2: the $POT genesis allocation table, checked (V0.4 p19 coverage, every minted token has a line, bucket
 * sums, sale principal, bond room, monthly cap, vesting shape), hashed the way `POTToken` verifies it
 * (keccak256(abi.encode(Line[]))), and turned into K0-3 simulator parameters so the same numbers drive the
 * coverage, unlock, PoL and seat-share tables. Integer arithmetic only; nothing here decides anything.
 */
import { encodeAbiParameters, keccak256 } from 'viem';
import { SIMULATOR_VERSION, atoms, count, exact, freezeDeep, invalid, label, list, mulDiv, ratioBps, requireDesignVersion } from './shared';

const DRAFT_FIELDS = ['schemaVersion', 'status', 'label', 'designVersion', 'token', 'genesisSupply', 'maxSupplyEffective', 'monthlyCapBps', 'seat', 'lines', 'sale', 'prices', 'pol'] as const;
const TOKEN_FIELDS = ['name', 'symbol', 'decimals'] as const;
const SEAT_FIELDS = ['potPerSeat', 'genesisSeats', 'seatCap', 'minLockDays', 'exitCooldownDays', 'epochDays'] as const;
const LINE_FIELDS = ['id', 'label', 'amount', 'vault', 'contract', 'release', 'vesting', 'buckets'] as const;
const VESTING_FIELDS = ['cliffEpochs', 'vestingEpochs'] as const;
const BUCKET_FIELDS = ['App', 'Stake', 'Launch', 'LaunchApp'] as const;
const SALE_FIELDS = ['seatPriceEthMilli', 'useOfFundsBps'] as const;
const USE_FIELDS = ['lp', 'reserve', 'build', 'growth'] as const;
const PRICE_FIELDS = ['ethUsdCents', 'potMarketUsdMicro', 'navUsdMicro'] as const;
const POL_FIELDS = ['appPerEpoch', 'launchAppPerEpoch', 'launchDeadlineEpochs', 'grossTicketSalesUnits', 'contributionRateBps', 'userShareBps'] as const;
const ZERO = BigInt(0);
const BPS = BigInt(10000);
const MIN_POL_MONTHS = 6;
const MIN_VESTING_EPOCHS = 12;

export type GenesisLine = Readonly<{
  id: string;
  label: string;
  amountAtoms: string;
  shareBps: string;
  vault: string;
  contract: string;
  release: string;
  vesting: Readonly<{ cliffEpochs: number; vestingEpochs: number }> | null;
  buckets: Readonly<Record<(typeof BUCKET_FIELDS)[number], string>> | null;
}>;

export type GenesisCheck = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-genesis-table-check';
  status: string;
  label: string;
  token: Readonly<{ name: string; symbol: string; decimals: number }>;
  genesisAtoms: string;
  maxSupplyEffectiveAtoms: string;
  bondRoomAtoms: string;
  bondRoomOfGenesisBps: string | null;
  bondRoomOfMaxBps: string | null;
  lines: readonly GenesisLine[];
  allocatedAtoms: string;
  balance: 'balanced' | 'unallocated' | 'over-allocated';
  differenceAtoms: string;
  seat: Readonly<{ potPerSeatAtoms: string; genesisSeats: number; seatCap: number; minLockDays: number; exitCooldownDays: number; epochDays: number; salePrincipalAtoms: string }>;
  monthlyCapAtoms: string;
  appBucketMonthsAtCap: string | null;
  launchAppEpochsCovered: string | null;
  checks: readonly Readonly<{ name: string; ok: boolean; detail: string }>[];
  ok: boolean;
  draft: Readonly<Record<string, unknown>>;
}>;

function unit(decimals: number): bigint {
  return BigInt(`1${'0'.repeat(decimals)}`);
}

function whole(value: unknown, field: string, decimals: number): bigint {
  return atoms(value, field) * unit(decimals);
}

function text(value: unknown, field: string, max = 400): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !/^[\x20-\x7e]+$/.test(value)) return invalid(field);
  return value;
}

/** Validates the draft and derives everything the table must satisfy before it can be frozen. */
export function checkGenesisTable(input: unknown): GenesisCheck {
  const data = exact(input, DRAFT_FIELDS, 'genesis table draft');
  if (data.schemaVersion !== 1) return invalid('schemaVersion');
  requireDesignVersion(data.designVersion);
  const status = label(data.status, 'status');
  const title = text(data.label, 'label');
  const token = exact(data.token, TOKEN_FIELDS, 'token');
  const decimals = count(token.decimals, 'decimals', 36);
  const genesis = whole(data.genesisSupply, 'genesisSupply', decimals);
  const max = whole(data.maxSupplyEffective, 'maxSupplyEffective', decimals);
  const capBps = BigInt(count(data.monthlyCapBps, 'monthlyCapBps', 10000));
  const seat = exact(data.seat, SEAT_FIELDS, 'seat');
  const potPerSeat = whole(seat.potPerSeat, 'potPerSeat', decimals);
  const genesisSeats = count(seat.genesisSeats, 'genesisSeats', 1_000_000);
  const seatCap = count(seat.seatCap, 'seatCap', 1_000_000);
  const minLockDays = count(seat.minLockDays, 'minLockDays', 36_500);
  const exitCooldownDays = count(seat.exitCooldownDays, 'exitCooldownDays', 36_500);
  const epochDays = count(seat.epochDays, 'epochDays', 3650);
  if (epochDays === 0) return invalid('epochDays');
  const sale = exact(data.sale, SALE_FIELDS, 'sale');
  atoms(sale.seatPriceEthMilli, 'seatPriceEthMilli');
  const use = exact(sale.useOfFundsBps, USE_FIELDS, 'useOfFundsBps');
  const useSum = USE_FIELDS.reduce((sum, key) => sum + count(use[key], key, 10000), 0);
  if (useSum !== 10000) return invalid('useOfFundsBps');
  const prices = exact(data.prices, PRICE_FIELDS, 'prices');
  list(prices.ethUsdCents, 'ethUsdCents', item => atoms(item, 'ethUsdCents'));
  list(prices.potMarketUsdMicro, 'potMarketUsdMicro', item => atoms(item, 'potMarketUsdMicro'));
  list(prices.navUsdMicro, 'navUsdMicro', item => atoms(item, 'navUsdMicro'));
  const pol = exact(data.pol, POL_FIELDS, 'pol');
  const appPerEpoch = whole(pol.appPerEpoch, 'appPerEpoch', decimals);
  const launchAppPerEpoch = whole(pol.launchAppPerEpoch, 'launchAppPerEpoch', decimals);
  const launchDeadlineEpochs = count(pol.launchDeadlineEpochs, 'launchDeadlineEpochs', 1000);
  list(pol.grossTicketSalesUnits, 'grossTicketSalesUnits', item => atoms(item, 'grossTicketSalesUnits'));
  count(pol.contributionRateBps, 'contributionRateBps', 10000);
  count(pol.userShareBps, 'userShareBps', 10000);

  const ids = new Set<string>();
  const lines = list(data.lines, 'lines', item => {
    const line = exact(item, LINE_FIELDS, 'line');
    const id = text(line.id, 'line id', 64);
    if (!/^[a-z0-9-]+$/.test(id) || ids.has(id)) return invalid('line id');
    ids.add(id);
    const amountAtoms = whole(line.amount, 'line amount', decimals);
    if (amountAtoms === ZERO) return invalid('line amount');
    let vesting: GenesisLine['vesting'] = null;
    if (line.vesting !== null) {
      const v = exact(line.vesting, VESTING_FIELDS, 'vesting');
      vesting = { cliffEpochs: count(v.cliffEpochs, 'cliffEpochs', 1000), vestingEpochs: count(v.vestingEpochs, 'vestingEpochs', 1000) };
    }
    let buckets: GenesisLine['buckets'] = null;
    if (line.buckets !== null) {
      const b = exact(line.buckets, BUCKET_FIELDS, 'buckets');
      buckets = { App: whole(b.App, 'App', decimals).toString(), Stake: whole(b.Stake, 'Stake', decimals).toString(), Launch: whole(b.Launch, 'Launch', decimals).toString(), LaunchApp: whole(b.LaunchApp, 'LaunchApp', decimals).toString() };
    }
    return {
      id, label: text(line.label, 'line label'), amountAtoms: amountAtoms.toString(), shareBps: ratioBps(amountAtoms, genesis) ?? '0',
      vault: text(line.vault, 'line vault', 64), contract: text(line.contract, 'line contract'), release: text(line.release, 'line release'), vesting, buckets,
    };
  });

  const allocated = lines.reduce((sum, line) => sum + BigInt(line.amountAtoms), ZERO);
  const balance: GenesisCheck['balance'] = allocated === genesis ? 'balanced' : allocated < genesis ? 'unallocated' : 'over-allocated';
  const reserve = lines.find(line => line.id === 'reward-reserve') ?? null;
  const bucketSum = reserve?.buckets ? BUCKET_FIELDS.reduce((sum, key) => sum + BigInt(reserve.buckets![key]), ZERO) : null;
  const salePrincipalRequired = potPerSeat * BigInt(genesisSeats);
  const saleLine = lines.find(line => line.id === 'sale-principal') ?? null;
  const monthlyCap = mulDiv(genesis, capBps, BPS);
  const appBucket = reserve?.buckets ? BigInt(reserve.buckets.App) : null;
  const launchAppBucket = reserve?.buckets ? BigInt(reserve.buckets.LaunchApp) : null;
  const appMonths = appBucket === null || monthlyCap === ZERO ? null : appBucket / monthlyCap;
  const launchEpochs = launchAppBucket === null || launchAppPerEpoch === ZERO ? null : launchAppBucket / launchAppPerEpoch;
  const vestingLines = lines.filter(line => line.vesting !== null);
  const checks = [
    { name: 'V0.4 p19 coverage: sale principal + LP + reward inventory + team and other lines <= genesis supply', ok: allocated <= genesis, detail: `${allocated} <= ${genesis}` },
    { name: 'every minted POT has a line: allocations == genesis supply', ok: balance === 'balanced', detail: `${balance}, difference ${(allocated > genesis ? allocated - genesis : genesis - allocated)}` },
    { name: 'max supply effective >= genesis supply', ok: max >= genesis, detail: `${max} >= ${genesis}` },
    { name: 'the reward reserve line splits into the four controller buckets exactly', ok: reserve !== null && bucketSum !== null && bucketSum === BigInt(reserve.amountAtoms), detail: reserve ? `${bucketSum} vs ${reserve.amountAtoms}` : 'no reward-reserve line' },
    { name: 'the sale principal line covers N_genesis x K', ok: saleLine !== null && BigInt(saleLine.amountAtoms) >= salePrincipalRequired, detail: saleLine ? `${saleLine.amountAtoms} >= ${salePrincipalRequired}` : 'no sale-principal line' },
    { name: 'the initial LP POT is its own line, apart from the sale principal (V0.4 p22)', ok: lines.some(line => line.id === 'initial-pol') && saleLine !== null, detail: lines.map(line => line.id).join(', ') },
    { name: `the App bucket lasts at least ${MIN_POL_MONTHS} months at the monthly cap`, ok: appMonths !== null && appMonths >= BigInt(MIN_POL_MONTHS), detail: `${appMonths ?? 'n/a'} months at ${monthlyCap} per month` },
    { name: 'the LaunchApp bucket covers its deadline', ok: launchEpochs !== null && launchEpochs >= BigInt(launchDeadlineEpochs), detail: `${launchEpochs ?? 'n/a'} epochs at ${launchAppPerEpoch} per epoch, deadline ${launchDeadlineEpochs}` },
    { name: `vesting lines have a cliff of at least one epoch and vest over at least ${MIN_VESTING_EPOCHS} epochs`, ok: vestingLines.length > 0 && vestingLines.every(line => line.vesting!.cliffEpochs >= 1 && line.vesting!.vestingEpochs >= MIN_VESTING_EPOCHS), detail: vestingLines.map(line => `${line.id} ${line.vesting!.cliffEpochs}+${line.vesting!.vestingEpochs}`).join(', ') || 'no vesting line' },
    { name: 'the seat cap covers the genesis seats', ok: seatCap >= genesisSeats, detail: `${seatCap} >= ${genesisSeats}` },
    { name: 'the App budget per epoch stays under the monthly cap', ok: appPerEpoch <= monthlyCap, detail: `${appPerEpoch} <= ${monthlyCap}` },
  ];
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-genesis-table-check' as const,
    status,
    label: title,
    token: { name: text(token.name, 'token name', 64), symbol: text(token.symbol, 'token symbol', 16), decimals },
    genesisAtoms: genesis.toString(),
    maxSupplyEffectiveAtoms: max.toString(),
    bondRoomAtoms: (max > genesis ? max - genesis : ZERO).toString(),
    bondRoomOfGenesisBps: ratioBps(max > genesis ? max - genesis : ZERO, genesis),
    bondRoomOfMaxBps: ratioBps(max > genesis ? max - genesis : ZERO, max),
    lines,
    allocatedAtoms: allocated.toString(),
    balance,
    differenceAtoms: (allocated > genesis ? allocated - genesis : genesis - allocated).toString(),
    seat: { potPerSeatAtoms: potPerSeat.toString(), genesisSeats, seatCap, minLockDays, exitCooldownDays, epochDays, salePrincipalAtoms: salePrincipalRequired.toString() },
    monthlyCapAtoms: monthlyCap.toString(),
    appBucketMonthsAtCap: appMonths === null ? null : appMonths.toString(),
    launchAppEpochsCovered: launchEpochs === null ? null : launchEpochs.toString(),
    checks,
    ok: checks.every(check => check.ok),
    draft: data as Record<string, unknown>,
  });
}

/** The `Line[]` the POTToken constructor takes and its hash, once every vault has an address. */
export function genesisTableHash(check: GenesisCheck, addresses: Readonly<Record<string, string>>) {
  const lines = check.lines.map(line => {
    const to = addresses[line.vault];
    if (typeof to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(to)) return invalid(`address for ${line.vault}`);
    return { to: to as `0x${string}`, amount: BigInt(line.amountAtoms) };
  });
  const encoded = encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] }], [lines]);
  return freezeDeep({ lines: lines.map(line => ({ to: line.to, amount: line.amount.toString() })), tableHash: keccak256(encoded) });
}

/** K0-3 simulator parameters driven by the draft; `base` supplies the PLAY side and the seat-share ranges. */
export function simulatorParameters(check: GenesisCheck, base: unknown) {
  const source = exact(base, ['schemaVersion', 'status', 'label', 'designVersion', 'rulesVersion', 'units', 'genesis', 'unlock', 'pol', 'seats'], 'base parameters');
  const baseUnits = source.units as Record<string, string>;
  const basePol = source.pol as Record<string, unknown>;
  const basePlay = basePol.play as Record<string, unknown>;
  const baseSeats = source.seats as Record<string, unknown>;
  const draft = check.draft;
  const decimals = check.token.decimals;
  const potUnit = unit(decimals);
  const priceScale = BigInt(1_000_000);
  const stableUnit = BigInt(1_000_000);
  const sale = draft.sale as { seatPriceEthMilli: string; useOfFundsBps: Record<string, number> };
  const prices = draft.prices as Record<string, string[]>;
  const pol = draft.pol as Record<string, unknown>;
  const line = (id: string) => check.lines.find(item => item.id === id) ?? null;
  const reserve = line('reward-reserve');
  const team = line('team');
  const ecosystem = line('ecosystem');
  const inventory = check.lines.filter(item => item.vault === 'TreasuryVault').reduce((sum, item) => sum + BigInt(item.amountAtoms), ZERO);
  const lpEthWei = BigInt(sale.seatPriceEthMilli) * BigInt('1000000000000000') * BigInt(check.seat.genesisSeats) * BigInt(sale.useOfFundsBps.lp) / BPS;
  const otherUnlocks: { label: string; epoch: number; atoms: string }[] = [];
  if (ecosystem?.vesting) {
    const total = BigInt(ecosystem.amountAtoms);
    const perEpoch = total / BigInt(ecosystem.vesting.vestingEpochs);
    for (let index = 1; index <= ecosystem.vesting.vestingEpochs; index++) {
      const last = index === ecosystem.vesting.vestingEpochs;
      otherUnlocks.push({ label: `ecosystem vesting ${index}`, epoch: ecosystem.vesting.cliffEpochs + index, atoms: (last ? total - perEpoch * BigInt(ecosystem.vesting.vestingEpochs - 1) : perEpoch).toString() });
    }
  }
  const laterSeats = check.seat.seatCap - check.seat.genesisSeats;
  const cohorts = [{ label: 'genesis seats', activationEpoch: 1, seats: check.seat.genesisSeats, exitRatioBps: 5000 }];
  if (laterSeats > 0) cohorts.push({ label: 'later activations (a quarter of the remaining cap)', activationEpoch: 4, seats: count(laterSeats - (laterSeats % 4), 'laterSeats', 1_000_000) / 4, exitRatioBps: 3000 });
  const playPrice = mulDiv(BigInt(basePlay.playPriceScaled as string), priceScale, BigInt(baseUnits.priceScale));
  return freezeDeep({
    schemaVersion: 1,
    status: 'illustrative',
    label: 'Simulator parameters derived from the K0-2 genesis allocation draft: ranges and examples, not decisions (D-K2 open)',
    designVersion: source.designVersion,
    rulesVersion: source.rulesVersion,
    units: { stablecoinUnit: stableUnit.toString(), potUnit: potUnit.toString(), playUnit: baseUnits.playUnit, priceScale: priceScale.toString(), ethUnit: '1000000000000000000' },
    genesis: {
      genesisSupplyAtoms: check.genesisAtoms,
      maxSupplyEffectiveAtoms: check.maxSupplyEffectiveAtoms,
      seatPotAtomsList: [check.seat.potPerSeatAtoms],
      genesisSeatsList: [check.seat.genesisSeats, check.seat.seatCap],
      initialLpPotAtoms: line('initial-pol')?.amountAtoms ?? '0',
      rewardReserve: {
        polAtoms: reserve?.buckets ? (BigInt(reserve.buckets.App) + BigInt(reserve.buckets.LaunchApp)).toString() : '0',
        stakeAtoms: reserve?.buckets?.Stake ?? '0',
        launchAtoms: reserve?.buckets?.Launch ?? '0',
      },
      teamAllocationAtoms: (BigInt(team?.amountAtoms ?? '0') + BigInt(ecosystem?.amountAtoms ?? '0')).toString(),
      protocolInventoryAtoms: inventory.toString(),
      monthlyCapBps: count((draft as { monthlyCapBps: number }).monthlyCapBps, 'monthlyCapBps', 10000),
    },
    unlock: {
      epochDays: check.seat.epochDays,
      minLockDays: check.seat.minLockDays,
      exitCooldownDays: check.seat.exitCooldownDays,
      seatPotAtoms: check.seat.potPerSeatAtoms,
      horizonEpochs: 36,
      cohorts,
      teamVesting: { totalAtoms: team?.amountAtoms ?? '0', cliffEpochs: team?.vesting?.cliffEpochs ?? 0, vestingEpochs: team?.vesting?.vestingEpochs ?? 1 },
      otherUnlocks,
      lpPotAtoms: line('initial-pol')?.amountAtoms ?? '0',
      lpEthWei: lpEthWei.toString(),
      ethUsdScaledList: prices.ethUsdCents.map(cents => (BigInt(cents) * BigInt(10_000)).toString()),
    },
    pol: {
      sponsorshipAtoms: '0',
      contributionRateBps: count(pol.contributionRateBps, 'contributionRateBps', 10000),
      grossTicketSalesAtomsList: (pol.grossTicketSalesUnits as string[]).map(units => (BigInt(units) * stableUnit).toString()),
      marketReferencePriceScaledList: prices.potMarketUsdMicro,
      navScaledList: prices.navUsdMicro,
      appBudgetAtomsList: [(BigInt(pol.appPerEpoch as string) * potUnit).toString(), check.monthlyCapAtoms],
      marketCapBps: 5000,
      navCapBps: 2500,
      singleDappCapBps: 2500,
      affiliatedCapBps: 2000,
      dailypotAffiliated: true,
      launchBudgetAtoms: (BigInt(pol.launchAppPerEpoch as string) * potUnit).toString(),
      userShareBps: count(pol.userShareBps, 'userShareBps', 10000),
      play: { ...basePlay, playPriceScaled: playPrice.toString() },
    },
    seats: {
      seatCap: check.seat.seatCap,
      activeSeatsList: [check.seat.genesisSeats, check.seat.genesisSeats + (laterSeats - (laterSeats % 2)) / 2, check.seat.seatCap],
      availableSurplusAtomsList: baseSeats.availableSurplusAtomsList,
      alphaBpsList: baseSeats.alphaBpsList,
      seatCounts: baseSeats.seatCounts,
    },
  });
}

/** Markdown for the evidence folder: the table, the derived values and the checks. */
export function renderGenesisCheck(check: GenesisCheck): string {
  const decimals = check.token.decimals;
  const whole = (value: string) => {
    const text = value.padStart(decimals + 1, '0');
    const integer = text.slice(0, text.length - decimals);
    return integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  };
  const percent = (bps: string | null) => (bps === null ? 'n/a' : `${(BigInt(bps) / BigInt(100)).toString()}.${(BigInt(bps) % BigInt(100)).toString().padStart(2, '0')}%`);
  const lines = [
    `# $${check.token.symbol} genesis allocation draft check`,
    '',
    `- Simulator: ${check.simulatorVersion}`,
    `- Status: ${check.status}. ${check.label}`,
    `- Genesis supply: ${whole(check.genesisAtoms)} ${check.token.symbol}; max supply (effective): ${whole(check.maxSupplyEffectiveAtoms)}; bond room: ${whole(check.bondRoomAtoms)} (${percent(check.bondRoomOfGenesisBps)} of genesis, ${percent(check.bondRoomOfMaxBps)} of the maximum)`,
    `- Allocated: ${whole(check.allocatedAtoms)} (${check.balance}, difference ${whole(check.differenceAtoms)})`,
    `- Seats: K = ${whole(check.seat.potPerSeatAtoms)} ${check.token.symbol}, N_genesis = ${check.seat.genesisSeats}, N_cap = ${check.seat.seatCap}, L = ${check.seat.minLockDays} days, T_exit = ${check.seat.exitCooldownDays} days; sale principal required ${whole(check.seat.salePrincipalAtoms)}`,
    `- Monthly reward cap at TGE: ${whole(check.monthlyCapAtoms)} ${check.token.symbol}; App bucket lasts ${check.appBucketMonthsAtCap ?? 'n/a'} months at the cap; LaunchApp bucket covers ${check.launchAppEpochsCovered ?? 'n/a'} epochs`,
    '',
    '## Lines',
    '',
    '| Line | Amount | Share | Vault | Contract | Vesting | Buckets | Release |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...check.lines.map(line => `| ${line.label} | ${whole(line.amountAtoms)} | ${percent(line.shareBps)} | ${line.vault} | ${line.contract} | ${line.vesting ? `cliff ${line.vesting.cliffEpochs} epochs, linear ${line.vesting.vestingEpochs} epochs` : 'none'} | ${line.buckets ? BUCKET_FIELDS.map(key => `${key} ${whole(line.buckets![key])}`).join('; ') : '-'} | ${line.release} |`),
    '',
    '## Checks',
    '',
    '| Check | Result | Detail |',
    '| --- | --- | --- |',
    ...check.checks.map(check => `| ${check.name} | ${check.ok ? 'ok' : 'FAILED'} | ${check.detail} |`),
    '',
    `Overall: ${check.ok ? 'every check passes' : 'at least one check fails'}. Nothing here is a decision; D-K2 freezes the table before the POTToken deployment.`,
    '',
  ];
  return lines.join('\n');
}
