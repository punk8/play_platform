/**
 * The whole-system deployment parameters: one file, every input named, nothing defaulted.
 *
 * DEPLOYMENT-RUNBOOK.md lists nine inputs with no defaults. This is where they are written down, in a form a
 * program checks before a single transaction is sent. A value that is not decided yet is `null`, and the check
 * names it with the decision it waits for (D-K…) and the stages that cannot be deployed without it. Unknown keys
 * are refused, so a misspelt field cannot be silently ignored and replaced by nothing.
 *
 * Pure: no chain access, no clock, no environment.
 */

export const STAGES = ['dailypot', 'k1', 'k2', 'k3', 'k4', 'k5'] as const;
export type Stage = (typeof STAGES)[number];

export type Address = `0x${string}`;
/** A reference to an address the plan itself predicts (for example the PLAY season contract a line pays). */
export type AddressRef = Readonly<{ ref: string }>;

export type PlatformParams = Readonly<{
  schemaVersion: 1;
  label: string;
  network: Readonly<{ chainId: number }>;
  stages: readonly Stage[];
  governance: Readonly<{
    safe: Address;
    timelock: Readonly<{ deploy: boolean; address: Address | null; minDelaySeconds: number; executorsOpen: boolean }>;
    guardian: Address;
    cashAllocator: Address;
  }>;
  /** `playPrice`: a key that prices PLAY rounds, for a test network with no PLAY market only. Absent on the main network, where the adapter prices every round from the market (v1.3 page 8). */
  operators: Readonly<{ publisher: Address; buybackExecutor: Address; volumeReporter: Address; playPrice?: Address | null; strategist: Address }>;
  assets: Readonly<{ unit: Readonly<{ address: Address; decimals: number; symbol: string }>; weth: Address; positionManager: Address }>;
  /** The real venue: Uniswap V3 and Chainlink on the target chain (PLATFORM-CHAIN-CHECKLIST.md sections 3 and 4). */
  venues: Readonly<{
    factory: Address;
    router: Address;
    /** The POT/WETH pool's fee tier; the pool terms frozen later must name the same one. */
    potPoolFee: number;
    /** The fee tier of the settlement/WETH pool a buyback crosses on its way to POT. */
    cashWethFee: number;
    ethUsdFeed: Address;
    /** The settlement asset's own dollar feed, or "none" to read one unit as one dollar. */
    unitUsdFeed: Address | 'none';
    /** The L2 sequencer uptime feed, or "none" where the chain has none (Robinhood Chain, 2026-09-23). */
    sequencerFeed: Address | 'none';
    sequencerGraceSeconds: number;
    maxFeedAgeSeconds: number;
    checkpointSpacingSeconds: number;
    buyback: Readonly<{ twapWindowSeconds: number; maxSpotDeviationBps: number; depthBandBps: number }>;
    bonds: Readonly<{ windowSeconds: number; validitySeconds: number; minDepth: string; depthBandBps: number }>;
  }>;
  calendar: Readonly<{ t0: number; epochLengthSeconds: number; seasonEpochs: number }>;
  dailypot: Readonly<{
    t0: number;
    marginRounds: number;
    community: Address;
    channel: Address;
    registration: Readonly<{ agreementHash: Address; revenueScopeHash: Address; contributionRateBps: number; termEnd: number; settlementPolicy: number }>;
  }>;
  play: Readonly<{
    name: string;
    symbol: string;
    lines: readonly Readonly<{ label: string; to: Address | AddressRef; amount: string }>[];
    stablecoinUnit: string;
    playUnit: string;
    priceScale: string;
  }>;
  pot: Readonly<{ genesisTable: unknown; teamBeneficiary: Address; ecosystemBeneficiary: Address }>;
  rewards: Readonly<{ challengePeriodSeconds: number }>;
  houses: Readonly<{ charterName: string; charterSymbol: string; rightsManifestHash: Address }>;
  seats: Readonly<{ potPerSeat: string; seatCap: number; minLockSeconds: number; exitCooldownSeconds: number }>;
  partner: Readonly<{ reviewPeriodSeconds: number }>;
  nav: Readonly<{ challengePeriodSeconds: number }>;
}>;

type Kind = 'address' | 'address-or-ref' | 'address-or-none' | 'uint' | 'atoms' | 'bytes32' | 'text' | 'bool' | 'bps' | 'object' | 'lines' | 'stages' | 'decimals' | 'fee-tier' | 'positive' | 'settlement-policy';

/** Every field, the decision it belongs to, and the stages that need it. `null` is allowed only while undecided. */
type Field = Readonly<{ path: string; kind: Kind; decision: string; stages: readonly Stage[] | 'all' }>;

export const FIELDS: readonly Field[] = Object.freeze([
  { path: 'network.chainId', kind: 'uint', decision: 'deployment target', stages: 'all' },
  { path: 'governance.safe', kind: 'address', decision: 'D-K8 (the confirming multisig; proposes to the Timelock)', stages: 'all' },
  { path: 'governance.timelock.deploy', kind: 'bool', decision: 'D-K8', stages: 'all' },
  { path: 'governance.timelock.minDelaySeconds', kind: 'uint', decision: 'D-K8 (Timelock delay)', stages: 'all' },
  { path: 'governance.timelock.executorsOpen', kind: 'bool', decision: 'D-K8 (whether anyone may execute a ready operation)', stages: 'all' },
  { path: 'governance.guardian', kind: 'address', decision: 'D-K8 (Guardian)', stages: 'all' },
  { path: 'governance.cashAllocator', kind: 'address', decision: 'D-K6 (who commits treasury cash within the budget the Timelock sets)', stages: ['k1'] },
  { path: 'operators.publisher', kind: 'address', decision: 'SA-D02 (the operator key that proposes roots, NAV snapshots and distributions)', stages: ['k1', 'k3'] },
  { path: 'operators.buybackExecutor', kind: 'address', decision: 'D-K6 (the operator key that executes buyback batches)', stages: ['k3'] },
  { path: 'operators.volumeReporter', kind: 'address', decision: 'D-K6 (the operator key that publishes each period’s traded volume for the buyback participation cap)', stages: ['k3'] },
  { path: 'operators.strategist', kind: 'address', decision: 'K4 (who may enter a strategy position)', stages: ['k4'] },
  { path: 'assets.unit.address', kind: 'address', decision: 'D-K10 (the settlement asset U)', stages: ['dailypot', 'k1', 'k3', 'k4'] },
  { path: 'assets.unit.decimals', kind: 'decimals', decision: 'D-K10', stages: ['dailypot', 'k1', 'k3', 'k4'] },
  { path: 'assets.unit.symbol', kind: 'text', decision: 'D-K10', stages: ['dailypot', 'k1', 'k3', 'k4'] },
  { path: 'assets.weth', kind: 'address', decision: 'K0-4 C5 (the POT/WETH pair of the protocol-owned pool)', stages: ['k2', 'k3'] },
  { path: 'assets.positionManager', kind: 'address', decision: 'K0-4 (the venue, verified item by item)', stages: ['k2', 'k3'] },
  { path: 'venues.factory', kind: 'address', decision: 'K0-4 (the V3 factory the position manager mints into)', stages: ['k3'] },
  { path: 'venues.router', kind: 'address', decision: 'K0-4 (SwapRouter02)', stages: ['k3'] },
  { path: 'venues.potPoolFee', kind: 'fee-tier', decision: 'D-K8 (the POT/WETH pool’s fee tier; the frozen pool terms must name the same)', stages: ['k3'] },
  { path: 'venues.cashWethFee', kind: 'fee-tier', decision: 'D-K6 (the settlement/WETH pool a buyback crosses)', stages: ['k3'] },
  { path: 'venues.ethUsdFeed', kind: 'address', decision: 'K0-4 C1 (Chainlink ETH/USD proxy)', stages: ['k3'] },
  { path: 'venues.unitUsdFeed', kind: 'address-or-none', decision: 'D-K10 (the settlement asset’s Chainlink dollar feed, or "none")', stages: ['k3'] },
  { path: 'venues.sequencerFeed', kind: 'address-or-none', decision: 'K0-4 C2 (the L2 sequencer uptime feed, or "none")', stages: ['k3'] },
  { path: 'venues.sequencerGraceSeconds', kind: 'uint', decision: 'K0-4 C2 (grace after a sequencer restart; 0 with "none")', stages: ['k3'] },
  { path: 'venues.maxFeedAgeSeconds', kind: 'positive', decision: 'D-K6 (the oldest feed answer a price may use; at least the feed’s heartbeat)', stages: ['k3'] },
  { path: 'venues.checkpointSpacingSeconds', kind: 'positive', decision: 'D-K11 (the least time between two price checkpoints)', stages: ['k3'] },
  { path: 'venues.buyback.twapWindowSeconds', kind: 'positive', decision: 'D-K6 (the buyback reference price’s window)', stages: ['k3'] },
  { path: 'venues.buyback.maxSpotDeviationBps', kind: 'bps', decision: 'D-K6 (how far the spot may be from the mean before nothing is bought)', stages: ['k3'] },
  { path: 'venues.buyback.depthBandBps', kind: 'bps', decision: 'D-K6 (the price band depth is measured in)', stages: ['k3'] },
  { path: 'venues.bonds.windowSeconds', kind: 'positive', decision: 'D-K11 (the bond reference window; never under thirty days)', stages: ['k5'] },
  { path: 'venues.bonds.validitySeconds', kind: 'positive', decision: 'D-K11 (how long a bond quote lasts)', stages: ['k5'] },
  { path: 'venues.bonds.minDepth', kind: 'atoms', decision: 'D-K11 (the market depth below which no bond is quoted)', stages: ['k5'] },
  { path: 'venues.bonds.depthBandBps', kind: 'bps', decision: 'D-K11 (the price band that depth is measured in)', stages: ['k5'] },
  { path: 'calendar.t0', kind: 'positive', decision: 'D-K9 (T0 of the epoch calendar)', stages: ['k1'] },
  { path: 'calendar.epochLengthSeconds', kind: 'positive', decision: 'A6 (epoch length)', stages: ['k1'] },
  { path: 'calendar.seasonEpochs', kind: 'positive', decision: 'A6 (epochs per season)', stages: ['k1'] },
  { path: 'dailypot.t0', kind: 'positive', decision: 'D-K9 (T0 of round 1)', stages: ['dailypot'] },
  { path: 'dailypot.marginRounds', kind: 'positive', decision: 'card 15 (drand margin)', stages: ['dailypot'] },
  { path: 'dailypot.community', kind: 'address', decision: 'DAILYPOT-PARAMS (community bucket multisig)', stages: ['dailypot'] },
  { path: 'dailypot.channel', kind: 'address', decision: 'DAILYPOT-PARAMS (channel bucket multisig)', stages: ['dailypot'] },
  { path: 'dailypot.registration.agreementHash', kind: 'bytes32', decision: 'the Dailypot agreement document hash', stages: ['k1'] },
  { path: 'dailypot.registration.revenueScopeHash', kind: 'bytes32', decision: 'the Dailypot revenue scope document hash', stages: ['k1'] },
  { path: 'dailypot.registration.contributionRateBps', kind: 'bps', decision: 'D-K3 (Dailypot contribution rate)', stages: ['k1'] },
  { path: 'dailypot.registration.termEnd', kind: 'positive', decision: 'the Dailypot agreement term', stages: ['k1'] },
  { path: 'dailypot.registration.settlementPolicy', kind: 'settlement-policy', decision: 'A10 (settlement policy)', stages: ['k1'] },
  { path: 'play.name', kind: 'text', decision: 'card 16 (PLAY token name)', stages: ['dailypot'] },
  { path: 'play.symbol', kind: 'text', decision: 'card 16 (PLAY symbol)', stages: ['dailypot'] },
  { path: 'play.lines', kind: 'lines', decision: 'card 16 (the 52% allocation table; not decided)', stages: ['dailypot'] },
  { path: 'play.stablecoinUnit', kind: 'atoms', decision: 'card 16 (S, one whole settlement unit)', stages: ['dailypot'] },
  { path: 'play.playUnit', kind: 'atoms', decision: 'card 16 (T, one whole PLAY)', stages: ['dailypot'] },
  { path: 'play.priceScale', kind: 'atoms', decision: 'card 16 (V, the price scale)', stages: ['dailypot'] },
  { path: 'pot.genesisTable', kind: 'object', decision: 'D-K2 (decided plan A; checked by checkGenesisTable)', stages: ['k1'] },
  { path: 'pot.teamBeneficiary', kind: 'address', decision: 'D-K2c (team beneficiary multisig)', stages: ['k1'] },
  { path: 'pot.ecosystemBeneficiary', kind: 'address', decision: 'D-K2c (ecosystem beneficiary multisig)', stages: ['k1'] },
  { path: 'rewards.challengePeriodSeconds', kind: 'positive', decision: 'D-K3 (reward root challenge period)', stages: ['k1'] },
  { path: 'houses.charterName', kind: 'text', decision: 'D-K7 (Charter name)', stages: ['k2'] },
  { path: 'houses.charterSymbol', kind: 'text', decision: 'D-K7 (Charter symbol)', stages: ['k2'] },
  { path: 'houses.rightsManifestHash', kind: 'bytes32', decision: 'D-K7 (rights manifest hash)', stages: ['k2'] },
  { path: 'seats.potPerSeat', kind: 'atoms', decision: 'D-K4 (K, POT principal per seat, in atoms)', stages: ['k2'] },
  { path: 'seats.seatCap', kind: 'uint', decision: 'D-K4 (N_cap)', stages: ['k2'] },
  { path: 'seats.minLockSeconds', kind: 'uint', decision: 'D-K4 (L, the minimum lock)', stages: ['k2'] },
  { path: 'seats.exitCooldownSeconds', kind: 'uint', decision: 'D-K4 (T_exit)', stages: ['k2'] },
  { path: 'partner.reviewPeriodSeconds', kind: 'positive', decision: 'K3-1 (distribution review period)', stages: ['k3'] },
  { path: 'nav.challengePeriodSeconds', kind: 'positive', decision: 'K3-4 (NAV challenge period)', stages: ['k3'] },
]);

/** A key the file may leave out altogether: it is not a decision waiting to be made, and the main network never has it. */
const OPTIONAL = 'optional';

/** The complete key tree of the file; anything else is refused. */
const SHAPE: Readonly<Record<string, unknown>> = Object.freeze({
  schemaVersion: true, label: true, stages: true,
  network: { chainId: true },
  governance: { safe: true, timelock: { deploy: true, address: true, minDelaySeconds: true, executorsOpen: true }, guardian: true, cashAllocator: true },
  operators: { publisher: true, buybackExecutor: true, volumeReporter: true, playPrice: OPTIONAL, strategist: true },
  assets: { unit: { address: true, decimals: true, symbol: true }, weth: true, positionManager: true },
  venues: {
    factory: true, router: true, potPoolFee: true, cashWethFee: true, ethUsdFeed: true, unitUsdFeed: true, sequencerFeed: true,
    sequencerGraceSeconds: true, maxFeedAgeSeconds: true, checkpointSpacingSeconds: true,
    buyback: { twapWindowSeconds: true, maxSpotDeviationBps: true, depthBandBps: true },
    bonds: { windowSeconds: true, validitySeconds: true, minDepth: true, depthBandBps: true },
  },
  calendar: { t0: true, epochLengthSeconds: true, seasonEpochs: true },
  dailypot: { t0: true, marginRounds: true, community: true, channel: true, registration: { agreementHash: true, revenueScopeHash: true, contributionRateBps: true, termEnd: true, settlementPolicy: true } },
  play: { name: true, symbol: true, lines: true, stablecoinUnit: true, playUnit: true, priceScale: true },
  pot: { genesisTable: true, teamBeneficiary: true, ecosystemBeneficiary: true },
  rewards: { challengePeriodSeconds: true },
  houses: { charterName: true, charterSymbol: true, rightsManifestHash: true },
  seats: { potPerSeat: true, seatCap: true, minLockSeconds: true, exitCooldownSeconds: true },
  partner: { reviewPeriodSeconds: true },
  nav: { challengePeriodSeconds: true },
});

export type Missing = Readonly<{ path: string; decision: string; stages: readonly Stage[] }>;
export type ParamsCheck = Readonly<
  | { ok: true; params: PlatformParams; missing: readonly Missing[]; errors: readonly string[] }
  | { ok: false; params: null; missing: readonly Missing[]; errors: readonly string[] }
>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ATOMS = /^(0|[1-9][0-9]*)$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function get(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);
}

function unknownKeys(node: unknown, shape: unknown, at: string, out: string[]): void {
  if (shape === true || shape === OPTIONAL || typeof node !== 'object' || node === null || Array.isArray(node)) return;
  for (const key of Object.keys(node)) {
    const next = (shape as Record<string, unknown>)[key];
    if (next === undefined) out.push(`unknown key ${at ? `${at}.` : ''}${key}`);
    else unknownKeys((node as Record<string, unknown>)[key], next, at ? `${at}.${key}` : key, out);
  }
  for (const [key, next] of Object.entries(shape as Record<string, unknown>)) {
    if (next === OPTIONAL) continue;
    if (!(key in (node as Record<string, unknown>))) out.push(`missing key ${at ? `${at}.` : ''}${key} (write null if it is not decided)`);
  }
}

function checkValue(kind: Kind, value: unknown, path: string, errors: string[]): void {
  const bad = (what: string): void => { errors.push(`${path}: ${what}`); };
  switch (kind) {
    case 'address':
      if (typeof value !== 'string' || !ADDRESS.test(value)) bad('not an address');
      else if (value.toLowerCase() === ZERO_ADDRESS) bad('the zero address is never a valid recipient or role holder');
      return;
    case 'bytes32':
      if (typeof value !== 'string' || !BYTES32.test(value)) bad('not a 32-byte hex value');
      else if (/^0x0{64}$/.test(value)) bad('a zero hash says nothing');
      return;
    case 'address-or-none':
      if (value === 'none') return;
      if (typeof value !== 'string' || !ADDRESS.test(value)) bad('an address, or "none"');
      else if (value.toLowerCase() === ZERO_ADDRESS) bad('write "none" rather than the zero address');
      return;
    case 'uint':
      if (!Number.isSafeInteger(value) || (value as number) < 0) bad('not a non-negative integer');
      return;
    case 'positive':
      if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > 0xffffffff) bad('a positive integer that fits in 32 bits');
      return;
    case 'fee-tier':
      if (![100, 500, 3000, 10000].includes(value as number)) bad('a V3 fee tier: 100, 500, 3000 or 10000');
      return;
    case 'decimals':
      if (!Number.isSafeInteger(value) || (value as number) < 4 || (value as number) > 36) bad('decimals must be 4 to 36 (DailypotRounds and the POT oracle refuse anything else)');
      return;
    case 'settlement-policy':
      if (value !== 0 && value !== 1) bad('0 (the dApp splits on chain) or 1 (it settles periodically); ProtocolRegistry has no other');
      return;
    case 'bps':
      if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 10000) bad('basis points must be 0 to 10000');
      return;
    case 'atoms':
      if (typeof value !== 'string' || !ATOMS.test(value) || value === '0') bad('a positive integer written as a decimal string');
      return;
    case 'text':
      if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !/^[\x20-\x7e]+$/.test(value)) bad('1 to 64 printable ASCII characters');
      return;
    case 'bool':
      if (typeof value !== 'boolean') bad('true or false');
      return;
    case 'object':
      if (typeof value !== 'object' || value === null || Array.isArray(value)) bad('an object');
      return;
    case 'stages':
      return;
    case 'lines': {
      if (!Array.isArray(value) || value.length === 0) return bad('a non-empty list of { label, to, amount }');
      value.forEach((line, i) => {
        const item = (line ?? {}) as Record<string, unknown>;
        const keys = Object.keys(item).sort().join(',');
        if (keys !== 'amount,label,to') bad(`line ${i} must have exactly label, to and amount`);
        if (typeof item.label !== 'string' || !/^[\x21-\x7e]{1,31}$/.test(item.label)) bad(`line ${i} label must be 1 to 31 printable characters`);
        const to = item.to;
        const isRef = typeof to === 'object' && to !== null && typeof (to as AddressRef).ref === 'string' && Object.keys(to).length === 1;
        if (!isRef && (typeof to !== 'string' || !ADDRESS.test(to) || to.toLowerCase() === ZERO_ADDRESS)) bad(`line ${i} to must be an address or { "ref": "<plan key>" }`);
        if (typeof item.amount !== 'string' || !ATOMS.test(item.amount) || item.amount === '0') bad(`line ${i} amount must be positive atoms as a string`);
      });
      return;
    }
    case 'address-or-ref':
      return;
  }
}

function needed(field: Field, stages: readonly Stage[]): readonly Stage[] {
  const wanted = field.stages === 'all' ? STAGES : field.stages;
  return wanted.filter(stage => stages.includes(stage));
}

/**
 * Checks a parameter file for the stages it says it deploys. `ok` means every value those stages need is present
 * and well formed; values other stages need may still be null, and are listed in `missing` for the record.
 */
export function checkParams(input: unknown): ParamsCheck {
  const errors: string[] = [];
  const missing: Missing[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return Object.freeze({ ok: false, params: null, missing: [], errors: ['the parameter file is not a JSON object'] });
  }
  unknownKeys(input, SHAPE, '', errors);
  const root = input as Record<string, unknown>;
  if (root.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (typeof root.label !== 'string' || root.label.length === 0) errors.push('label must say what this file is for');
  const stages = Array.isArray(root.stages) ? root.stages : [];
  if (!Array.isArray(root.stages) || stages.length === 0 || stages.some(stage => !STAGES.includes(stage as Stage)) || new Set(stages).size !== stages.length) {
    errors.push(`stages must be a non-empty list drawn from ${STAGES.join(', ')}`);
  }
  const selected = stages.filter((stage): stage is Stage => STAGES.includes(stage as Stage));
  for (const field of FIELDS) {
    const value = get(input, field.path);
    const need = needed(field, selected);
    if (value === null || value === undefined) {
      const all = field.stages === 'all' ? STAGES : field.stages;
      if (value === null) missing.push({ path: field.path, decision: field.decision, stages: all });
      if (need.length > 0) errors.push(`${field.path} is not decided (${field.decision}) and ${need.join(', ')} cannot be deployed without it`);
      continue;
    }
    checkValue(field.kind, value, field.path, errors);
  }
  // A test network with no PLAY market may price rounds by a key; the main network never does (v1.3 page 8).
  const playPrice = get(input, 'operators.playPrice');
  if (playPrice !== undefined && playPrice !== null) {
    checkValue('address', playPrice, 'operators.playPrice', errors);
    if (get(input, 'network.chainId') === 4663) errors.push('operators.playPrice must not be set on the main network: a PLAY round is priced from the market by the adapter, never by a key (v1.3 page 8)');
  }
  const timelock = get(input, 'governance.timelock') as Record<string, unknown> | undefined;
  if (timelock && typeof timelock === 'object') {
    const address = timelock.address;
    if (timelock.deploy === true && address !== null) errors.push('governance.timelock.address must be null when the Timelock is deployed here');
    if (timelock.deploy === false && (typeof address !== 'string' || !ADDRESS.test(address))) errors.push('governance.timelock.address must name the existing Timelock when deploy is false');
  }
  // Stage dependencies within one run or across runs are the plan's to check; the file only has to be coherent.
  if (selected.includes('dailypot') && !selected.includes('k1')) {
    errors.push('dailypot is deployed with k1: its protocol share goes to the receiver the platform registry creates for it');
  }
  // The oracle and the quoter refuse these at construction; saying so here names the field instead.
  if (selected.includes('k3')) {
    const sequencer = get(input, 'venues.sequencerFeed');
    const grace = get(input, 'venues.sequencerGraceSeconds');
    if (typeof sequencer === 'string' && sequencer !== 'none' && grace === 0) errors.push('venues.sequencerGraceSeconds must be positive when a sequencer feed is named');
  }
  const bondWindow = get(input, 'venues.bonds.windowSeconds');
  if (selected.includes('k5') && typeof bondWindow === 'number' && bondWindow < 30 * 86400) errors.push('venues.bonds.windowSeconds must be at least thirty days (V0.4 page 29)');
  // Distinct roles are distinct keys: a publisher that also confirms defeats the challenge period.
  const safe = (get(input, 'governance.safe') as string | null)?.toLowerCase();
  const publisher = (get(input, 'operators.publisher') as string | null)?.toLowerCase();
  if (safe && publisher && safe === publisher) errors.push('operators.publisher must not be the Safe: the publisher proposes and the Safe confirms, and one key doing both makes the challenge period decorative');
  const guardian = (get(input, 'governance.guardian') as string | null)?.toLowerCase();
  if (guardian && safe && guardian === safe) errors.push('governance.guardian must be its own key, not the Safe');
  if (errors.length > 0) return Object.freeze({ ok: false, params: null, missing: Object.freeze(missing), errors: Object.freeze(errors) });
  return Object.freeze({ ok: true, params: input as PlatformParams, missing: Object.freeze(missing), errors: Object.freeze([]) });
}
