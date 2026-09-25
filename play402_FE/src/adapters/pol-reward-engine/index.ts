/**
 * Proof of Liquidity reward engine (Playpot platform, V0.4 p20, p21, p28, p30).
 *
 * One canonical epoch snapshot in, one deterministic result out: E_app and its binding term, the per-dApp
 * weights and caps, the launch fill, and for every (dApp, bucket) with a non-zero amount a Merkle root whose
 * leaves are the V0.4 p28 leaf structure, plus the exact `propose` inputs for the RewardRootManager.
 *
 * Two calculation versions, each a fixed set of snapshot fields:
 *   - `pol-engine-v1`: one leaf per allocation, `trancheId = 0`.
 *   - `pol-engine-v2`: the same allocations, each split into tranches by the snapshot's `tranchesBps` (V0.4 p21:
 *     confirmed POT pays on a vesting schedule, 50%/25%/25% configurable, no default). A tranche part is
 *     `floor(amount × bps / 10000)` and the **last tranche takes the rounding**, so an allocation's parts add up to
 *     it exactly and rounding only ever pays later, never earlier. A part of zero is not written. The delays are
 *     the on-chain schedule `scheduleId` names; the engine never sees them, the operator checks their count.
 * A v1 snapshot computes exactly as before, so every root already proposed can still be recomputed.
 *
 * Pure: integer arithmetic on bigint, no clock, no network, no randomness, no floating point. Anyone with the
 * same snapshot must get the same root; the Python generator in x402/test/fixtures/pol-engine-vectors.py is
 * the independent oracle and the Solidity tests claim its leaves on chain.
 *
 * Rules: P3-POL-REWARD-CONTRACT.md sections 3, 5 and 6.
 */
import { encodeAbiParameters, keccak256, stringToHex, type Hex } from 'viem';

/** The version this build writes; `ENGINE_VERSIONS` are the ones it can recompute. */
export const ENGINE_VERSION = 'pol-engine-v2';
export const ENGINE_VERSIONS = Object.freeze(['pol-engine-v1', 'pol-engine-v2'] as const);
export type EngineVersion = (typeof ENGINE_VERSIONS)[number];
export const DESIGN_VERSION = 'playpot-technical-plan-v0.4-20260917';
/** Bucket indices of CapitalAllocationController.Bucket. */
export const BUCKET_INDEX = Object.freeze({ App: 0, LaunchApp: 3 } as const);

export type EngineErrorCode =
  | 'INVALID_ENGINE_INPUT'
  | 'UNSUPPORTED_ENGINE_VERSION'
  | 'UNSUPPORTED_DESIGN_VERSION'
  | 'DUPLICATE_PROTOCOL'
  | 'DUPLICATE_WALLET_ENTRY'
  | 'SNAPSHOT_TOO_LARGE';

const MESSAGES: Record<EngineErrorCode, string> = {
  INVALID_ENGINE_INPUT: 'Invalid engine input.',
  UNSUPPORTED_ENGINE_VERSION: 'Unsupported engine version.',
  UNSUPPORTED_DESIGN_VERSION: 'Unsupported design version.',
  DUPLICATE_PROTOCOL: 'Protocol ids must be distinct.',
  DUPLICATE_WALLET_ENTRY: 'Merge a wallet within a round before computing the epoch.',
  SNAPSHOT_TOO_LARGE: 'The snapshot exceeds the engine limits.',
};

export class PolRewardEngineError extends Error {
  constructor(public readonly code: EngineErrorCode) {
    super(MESSAGES[code]);
    this.name = 'PolRewardEngineError';
  }
}

const BPS = BigInt(10000);
const ZERO = BigInt(0);
const WEIGHT_CURRENT_BPS = BigInt(8000);
const WEIGHT_HISTORY_BPS = BigInt(2000);
const MAX_HISTORY = 3;
const MAX_PROTOCOLS = 64;
const MAX_CONTRIBUTIONS = 100000;
const MAX_ROUNDS = 10000;
const MAX_ENTRIES_PER_ROUND = 500000;
const MAX_ENTRIES_TOTAL = 2000000;
const MAX_CANONICAL_NODES = 10000000;
const MAX_LABEL = 64;
const MAX_TRANCHES = 16;
const MAX_COUNT = 9007199254740991;

const SNAPSHOT_FIELDS = [
  'engineVersion', 'designVersion', 'chainId', 'epochId', 'blockRange', 'distributor', 'asset', 'nextRootId', 'ledgerVersion',
  'scheduleId', 'rightsVersion', 'eligibilityVersion', 'units', 'price', 'budget', 'protocols',
] as const;
/** v2 adds exactly one field: how each allocation splits across the schedule's tranches. */
const SNAPSHOT_FIELDS_V2 = [...SNAPSHOT_FIELDS, 'tranchesBps'] as const;
const RANGE_FIELDS = ['fromBlock', 'toBlock'] as const;
const UNIT_FIELDS = ['potUnit', 'stablecoinUnit', 'priceScale'] as const;
const PRICE_FIELDS = ['marketReferencePriceScaled', 'marketBlock', 'navScaled', 'navBlock', 'maxAgeBlocks'] as const;
const BUDGET_FIELDS = [
  'appBudgetAtoms', 'launchAppBudgetAtoms', 'launchAppProtocolId', 'marketCapBps', 'navCapBps', 'singleDappCapBps', 'affiliatedCapBps',
] as const;
const PROTOCOL_FIELDS = ['protocolId', 'label', 'affiliated', 'userShareBps', 'operator', 'contributions', 'history', 'participation'] as const;
const CONTRIBUTION_FIELDS = ['txHash', 'amountAtoms'] as const;
const HISTORY_FIELDS = ['epochId', 'contributionAtoms'] as const;
const ROUND_FIELDS = ['roundId', 'entries'] as const;
const ENTRY_FIELDS = ['wallet', 'eligibleAtoms'] as const;

const LEAF_TYPES = [
  { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' },
  { type: 'address' }, { type: 'uint256' }, { type: 'uint256' },
] as const;
const ASSET_TOTALS_TYPES = [{ type: 'address' }, { type: 'uint256' }] as const;
const ZERO_HASH = `0x${'0'.repeat(64)}` as Hex;
const EMPTY_TREE = Object.freeze({ root: ZERO_HASH, proofs: Object.freeze([]) as readonly (readonly Hex[])[] });

export type PauseReason = 'market-price-unavailable' | 'market-price-stale' | 'nav-unavailable' | 'nav-stale';
export type BindingTerm = 'budget' | 'nav' | 'market' | 'paused';
export type BucketName = 'App' | 'LaunchApp';

/** One claimable part. A v2 allocation is several of these, one per tranche, all with its `allocationId`. */
export type RewardLeaf = Readonly<{
  allocationId: number;
  beneficiary: Hex;
  role: 'user' | 'operator';
  houseId: 0;
  asset: Hex;
  rawAmountAtoms: string;
  trancheId: number;
  leafHash: Hex;
  proof: readonly Hex[];
}>;

export type RewardRoot = Readonly<{
  rootId: number;
  protocolId: number;
  bucket: BucketName;
  bucketIndex: 0 | 3;
  amountAtoms: string;
  userPoolAtoms: string;
  operatorShareAtoms: string;
  splitDustAtoms: string;
  userDustAtoms: string;
  dustAtoms: string;
  totalAtoms: string;
  leafCount: number;
  merkleRoot: Hex;
  assetTotalsHash: Hex;
  leaves: readonly RewardLeaf[];
}>;

/** Exactly the fields of RewardRootManager.RootInput. */
export type RootProposal = Readonly<{
  rootId: number;
  epochId: number;
  protocolId: number;
  bucket: 0 | 3;
  total: string;
  leafCount: number;
  merkleRoot: Hex;
  snapshotHash: Hex;
  calculationVersion: Hex;
  rightsVersion: Hex;
  eligibilityVersion: Hex;
  scheduleId: number;
  expectedLedgerVersion: number;
}>;

export type EpochRewards = Readonly<{
  engineVersion: EngineVersion;
  designVersion: typeof DESIGN_VERSION;
  chainId: number;
  epochId: number;
  blockRange: Readonly<{ fromBlock: number; toBlock: number }>;
  snapshotHash: Hex;
  calculationVersion: Hex;
  rightsVersion: Hex;
  eligibilityVersion: Hex;
  status: 'computed' | 'paused';
  pauseReason: PauseReason | null;
  contributionAtoms: string;
  effectivePriceScaled: string | null;
  marketTermAtoms: string;
  navTermAtoms: string;
  eAppAtoms: string;
  bindingTerm: BindingTerm;
  weights: readonly Readonly<{ protocolId: number; contributionAtoms: string; historyMeanAtoms: string; weightAtoms: string }>[];
  protocols: readonly Readonly<{
    protocolId: number;
    rawShareAtoms: string;
    effectiveCapBps: number;
    cappedRewardAtoms: string;
    launchFillAtoms: string;
  }>[];
  retainedAtoms: string;
  launchUnusedAtoms: string;
  roots: readonly RewardRoot[];
  proposals: readonly RootProposal[];
}>;

type Protocol = Readonly<{
  protocolId: number;
  affiliated: boolean;
  userShareBps: bigint;
  operator: Hex;
  contribution: bigint;
  history: readonly bigint[];
  weights: ReadonlyMap<Hex, bigint>;
}>;

type Snapshot = Readonly<{
  engineVersion: EngineVersion;
  /** The split of every allocation; v1 is the single tranche `[10000]`. */
  tranchesBps: readonly bigint[];
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  distributor: Hex;
  asset: Hex;
  nextRootId: number;
  ledgerVersion: number;
  scheduleId: number;
  rightsVersion: string;
  eligibilityVersion: string;
  potUnit: bigint;
  stablecoinUnit: bigint;
  priceScale: bigint;
  market: bigint | null;
  marketBlock: number | null;
  nav: bigint | null;
  navBlock: number | null;
  maxAgeBlocks: number;
  appBudget: bigint;
  launchAppBudget: bigint;
  launchAppProtocolId: number | null;
  marketCapBps: bigint;
  navCapBps: bigint;
  singleDappCapBps: number;
  affiliatedCapBps: number;
  protocols: readonly Protocol[];
}>;

// ============ validation ============

function fail(code: EngineErrorCode): never {
  throw new PolRewardEngineError(code);
}

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('INVALID_ENGINE_INPUT');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail('INVALID_ENGINE_INPUT');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length) return fail('INVALID_ENGINE_INPUT');
  for (const key of keys) {
    if (typeof key !== 'string' || !fields.includes(key)) return fail('INVALID_ENGINE_INPUT');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) return fail('INVALID_ENGINE_INPUT');
  }
  return value as Record<string, unknown>;
}

function count(value: unknown, max = MAX_COUNT, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return fail('INVALID_ENGINE_INPUT');
  return value;
}

function atoms(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return fail('INVALID_ENGINE_INPUT');
  return BigInt(value);
}

function positiveAtoms(value: unknown): bigint {
  const parsed = atoms(value);
  if (parsed === ZERO) return fail('INVALID_ENGINE_INPUT');
  return parsed;
}

/** `null` and `'0'` both mean "not available" (V0.4 p20: unavailable or zero pauses). */
function optionalPrice(value: unknown): bigint | null {
  if (value === null) return null;
  const parsed = atoms(value);
  return parsed === ZERO ? null : parsed;
}

function optionalCount(value: unknown, max: number): number | null {
  return value === null ? null : count(value, max);
}

function bps(value: unknown): number {
  return count(value, 10000);
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') return fail('INVALID_ENGINE_INPUT');
  return value;
}

function label(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LABEL || !/^[ -~]+$/.test(value)) {
    return fail('INVALID_ENGINE_INPUT');
  }
  return value;
}

function address(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/.test(value)) return fail('INVALID_ENGINE_INPUT');
  return value as Hex;
}

function hash32(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) return fail('INVALID_ENGINE_INPUT');
  return value as Hex;
}

function items<T>(value: unknown, max: number, parse: (item: unknown) => T, min = 0): readonly T[] {
  if (!Array.isArray(value) || value.length < min) return fail('INVALID_ENGINE_INPUT');
  if (value.length > max) return fail('SNAPSHOT_TOO_LARGE');
  return value.map(item => parse(item));
}

function parseProtocol(value: unknown, epochId: number, budget: { entries: number }): Protocol {
  const data = record(value, PROTOCOL_FIELDS);
  const protocolId = count(data.protocolId, MAX_COUNT, 1);
  label(data.label);
  const affiliated = flag(data.affiliated);
  const userShareBps = BigInt(bps(data.userShareBps));
  const operator = address(data.operator);
  let contribution = ZERO;
  for (const item of items(data.contributions, MAX_CONTRIBUTIONS, entry => record(entry, CONTRIBUTION_FIELDS))) {
    hash32(item.txHash);
    contribution += atoms(item.amountAtoms);
  }
  const seenEpochs = new Set<number>();
  if (Array.isArray(data.history) && data.history.length > MAX_HISTORY) fail('INVALID_ENGINE_INPUT');
  const history = items(data.history, MAX_HISTORY, entry => {
    const row = record(entry, HISTORY_FIELDS);
    const historyEpoch = count(row.epochId, epochId - 1, 1);
    if (seenEpochs.has(historyEpoch)) return fail('INVALID_ENGINE_INPUT');
    seenEpochs.add(historyEpoch);
    return atoms(row.contributionAtoms);
  });
  const weights = new Map<Hex, bigint>();
  for (const round of items(data.participation, MAX_ROUNDS, entry => record(entry, ROUND_FIELDS))) {
    count(round.roundId);
    const seenWallets = new Set<Hex>();
    for (const entry of items(round.entries, MAX_ENTRIES_PER_ROUND, item => record(item, ENTRY_FIELDS))) {
      const wallet = address(entry.wallet);
      const eligible = atoms(entry.eligibleAtoms);
      if (seenWallets.has(wallet)) return fail('DUPLICATE_WALLET_ENTRY');
      seenWallets.add(wallet);
      if (++budget.entries > MAX_ENTRIES_TOTAL) return fail('SNAPSHOT_TOO_LARGE');
      weights.set(wallet, (weights.get(wallet) ?? ZERO) + eligible);
    }
  }
  return { protocolId, affiliated, userShareBps, operator, contribution, history, weights };
}

/** Positive shares adding up to exactly 10000: every atom of an allocation lands in exactly one tranche. */
function parseTranches(value: unknown): readonly bigint[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TRANCHES) return fail('INVALID_ENGINE_INPUT');
  const shares = value.map(item => BigInt(count(item, 10000, 1)));
  let total = ZERO;
  for (const share of shares) total += share;
  if (total !== BPS) fail('INVALID_ENGINE_INPUT');
  return shares;
}

function parseSnapshot(input: unknown): Snapshot {
  // The field set depends on the version, and the version is read only once the keys are known to be plain data.
  const split = typeof input === 'object' && input !== null && Object.prototype.hasOwnProperty.call(input, 'tranchesBps');
  const data = record(input, split ? SNAPSHOT_FIELDS_V2 : SNAPSHOT_FIELDS);
  if (!(ENGINE_VERSIONS as readonly unknown[]).includes(data.engineVersion)) fail('UNSUPPORTED_ENGINE_VERSION');
  const engineVersion = data.engineVersion as EngineVersion;
  // v1 has no split and v2 always states one: neither version has a default the other would silently fill in.
  if (split !== (engineVersion === 'pol-engine-v2')) fail('INVALID_ENGINE_INPUT');
  const tranchesBps = split ? parseTranches(data.tranchesBps) : [BPS];
  if (data.designVersion !== DESIGN_VERSION) fail('UNSUPPORTED_DESIGN_VERSION');
  const chainId = count(data.chainId, MAX_COUNT, 1);
  const epochId = count(data.epochId, MAX_COUNT, 1);
  const range = record(data.blockRange, RANGE_FIELDS);
  const fromBlock = count(range.fromBlock);
  const toBlock = count(range.toBlock, MAX_COUNT, fromBlock);
  const distributor = address(data.distributor);
  const asset = address(data.asset);
  const nextRootId = count(data.nextRootId, MAX_COUNT, 1);
  const ledgerVersion = count(data.ledgerVersion);
  const scheduleId = count(data.scheduleId, MAX_COUNT, 1);
  const rightsVersion = label(data.rightsVersion);
  const eligibilityVersion = label(data.eligibilityVersion);
  const units = record(data.units, UNIT_FIELDS);
  const price = record(data.price, PRICE_FIELDS);
  const market = optionalPrice(price.marketReferencePriceScaled);
  const marketBlock = optionalCount(price.marketBlock, toBlock);
  const nav = optionalPrice(price.navScaled);
  const navBlock = optionalCount(price.navBlock, toBlock);
  if ((market !== null && marketBlock === null) || (nav !== null && navBlock === null)) fail('INVALID_ENGINE_INPUT');
  const budget = record(data.budget, BUDGET_FIELDS);
  const entryBudget = { entries: 0 };
  const protocols = items(data.protocols, MAX_PROTOCOLS, item => parseProtocol(item, epochId, entryBudget), 1)
    .slice()
    .sort((left, right) => left.protocolId - right.protocolId);
  for (let index = 1; index < protocols.length; index++) {
    if (protocols[index].protocolId === protocols[index - 1].protocolId) fail('DUPLICATE_PROTOCOL');
  }
  const launchAppProtocolId = budget.launchAppProtocolId === null ? null : count(budget.launchAppProtocolId, MAX_COUNT, 1);
  if (launchAppProtocolId !== null && !protocols.some(p => p.protocolId === launchAppProtocolId)) fail('INVALID_ENGINE_INPUT');
  return {
    engineVersion,
    tranchesBps,
    chainId,
    epochId,
    fromBlock,
    toBlock,
    distributor,
    asset,
    nextRootId,
    ledgerVersion,
    scheduleId,
    rightsVersion,
    eligibilityVersion,
    potUnit: positiveAtoms(units.potUnit),
    stablecoinUnit: positiveAtoms(units.stablecoinUnit),
    priceScale: positiveAtoms(units.priceScale),
    market,
    marketBlock,
    nav,
    navBlock,
    maxAgeBlocks: count(price.maxAgeBlocks),
    appBudget: atoms(budget.appBudgetAtoms),
    launchAppBudget: atoms(budget.launchAppBudgetAtoms),
    launchAppProtocolId,
    marketCapBps: BigInt(bps(budget.marketCapBps)),
    navCapBps: BigInt(bps(budget.navCapBps)),
    singleDappCapBps: bps(budget.singleDappCapBps),
    affiliatedCapBps: bps(budget.affiliatedCapBps),
    protocols,
  };
}

// ============ canonical JSON and hashing ============

/** Sorted keys, no whitespace, JSON string escaping: the same bytes from any implementation. */
export function canonicalJson(value: unknown): string {
  let nodes = 0;
  function visit(node: unknown): string {
    if (++nodes > MAX_CANONICAL_NODES) return fail('SNAPSHOT_TOO_LARGE');
    if (node === null || typeof node === 'boolean' || typeof node === 'string') return JSON.stringify(node);
    if (typeof node === 'number') {
      if (!Number.isSafeInteger(node)) return fail('INVALID_ENGINE_INPUT');
      return JSON.stringify(node);
    }
    if (Array.isArray(node)) return `[${node.map(item => visit(item)).join(',')}]`;
    if (typeof node !== 'object') return fail('INVALID_ENGINE_INPUT');
    const keys = Object.keys(node).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${visit((node as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return visit(value);
}

function hashText(text: string): Hex {
  return keccak256(stringToHex(text));
}

export type LeafFields = Readonly<{
  chainId: number;
  distributor: Hex;
  rootId: number;
  allocationId: number;
  beneficiary: Hex;
  houseId: number;
  asset: Hex;
  rawAmountAtoms: string;
  trancheId: number;
}>;

/** keccak256(bytes.concat(keccak256(abi.encode(...)))) of the V0.4 p28 leaf. */
export function leafHash(fields: LeafFields): Hex {
  const encoded = encodeAbiParameters(LEAF_TYPES, [
    BigInt(fields.chainId),
    fields.distributor,
    BigInt(fields.rootId),
    BigInt(fields.allocationId),
    fields.beneficiary,
    BigInt(fields.houseId),
    fields.asset,
    BigInt(fields.rawAmountAtoms),
    BigInt(fields.trancheId),
  ]);
  return keccak256(keccak256(encoded));
}

function pairHash(left: Hex, right: Hex): Hex {
  const [lo, hi] = left <= right ? [left, right] : [right, left];
  return keccak256(`0x${lo.slice(2)}${hi.slice(2)}` as Hex);
}

/** Leaves sorted ascending, adjacent pairs hashed commutatively, an odd last node promoted unchanged. */
export function buildMerkleTree(leaves: readonly Hex[]): Readonly<{ root: Hex; proofs: readonly (readonly Hex[])[] }> {
  if (leaves.length === 0) fail('INVALID_ENGINE_INPUT');
  if (leaves.length > MAX_ENTRIES_TOTAL) fail('SNAPSHOT_TOO_LARGE');
  const order = leaves.map((_, index) => index).sort((a, b) => (leaves[a] < leaves[b] ? -1 : leaves[a] > leaves[b] ? 1 : a - b));
  let level = order.map(index => leaves[index]);
  const positions = new Map<number, number>();
  order.forEach((original, rank) => positions.set(original, rank));
  const proofs: Hex[][] = leaves.map(() => []);
  while (level.length > 1) {
    const next: Hex[] = [];
    for (let j = 0; j < level.length; j += 2) {
      next.push(j + 1 < level.length ? pairHash(level[j], level[j + 1]) : level[j]);
    }
    for (const [original, position] of positions) {
      const sibling = position ^ 1;
      if (sibling < level.length) proofs[original].push(level[sibling]);
      positions.set(original, position >> 1);
    }
    level = next;
  }
  return Object.freeze({ root: level[0], proofs: Object.freeze(proofs.map(proof => Object.freeze(proof))) });
}

export function verifyProof(proof: readonly Hex[], root: Hex, leaf: Hex): boolean {
  let node = leaf;
  for (const sibling of proof) node = pairHash(node, sibling);
  return node === root;
}

// ============ the engine ============

function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b) / d;
}

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) freezeDeep((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** `rootId` is consumed only when the root has leaves; an empty root reports `rootId: 0` and is never proposed. */
function buildRoot(s: Snapshot, protocol: Protocol, bucket: BucketName, amount: bigint, rootId: number): RewardRoot {
  const userPool = mulDiv(amount, protocol.userShareBps, BPS);
  const operatorShare = mulDiv(amount, BPS - protocol.userShareBps, BPS);
  const splitDust = amount - userPool - operatorShare;
  let totalWeight = ZERO;
  for (const weight of protocol.weights.values()) totalWeight += weight;
  const drafts: { beneficiary: Hex; role: 'user' | 'operator'; amount: bigint }[] = [];
  let allocated = ZERO;
  if (totalWeight > ZERO) {
    for (const [wallet, weight] of protocol.weights) {
      const share = mulDiv(userPool, weight, totalWeight);
      if (share > ZERO) {
        drafts.push({ beneficiary: wallet, role: 'user', amount: share });
        allocated += share;
      }
    }
  }
  const userDust = userPool - allocated;
  if (operatorShare > ZERO) drafts.push({ beneficiary: protocol.operator, role: 'operator', amount: operatorShare });
  drafts.sort((left, right) => {
    if (left.beneficiary !== right.beneficiary) return left.beneficiary < right.beneficiary ? -1 : 1;
    return (left.role === 'user' ? 0 : 1) - (right.role === 'user' ? 0 : 1);
  });
  // The allocation id is the draft's position; each tranche of it is its own leaf under the same id.
  const parts: { allocationId: number; beneficiary: Hex; role: 'user' | 'operator'; amount: bigint; trancheId: number }[] = [];
  drafts.forEach((draft, allocationId) => {
    let placed = ZERO;
    s.tranchesBps.forEach((bps, trancheId) => {
      const part = trancheId === s.tranchesBps.length - 1 ? draft.amount - placed : mulDiv(draft.amount, bps, BPS);
      placed += part;
      if (part > ZERO) parts.push({ allocationId, beneficiary: draft.beneficiary, role: draft.role, amount: part, trancheId });
    });
  });
  const effectiveRootId = parts.length === 0 ? 0 : rootId;
  const hashes = parts.map(part => leafHash({
    chainId: s.chainId,
    distributor: s.distributor,
    rootId: effectiveRootId,
    allocationId: part.allocationId,
    beneficiary: part.beneficiary,
    houseId: 0,
    asset: s.asset,
    rawAmountAtoms: part.amount.toString(),
    trancheId: part.trancheId,
  }));
  // No leaf at all (an amount too small to floor into a single share): nothing to propose, the amount is dust.
  const tree = hashes.length === 0 ? EMPTY_TREE : buildMerkleTree(hashes);
  let total = ZERO;
  const leaves = parts.map((part, index): RewardLeaf => {
    total += part.amount;
    return {
      allocationId: part.allocationId,
      beneficiary: part.beneficiary,
      role: part.role,
      houseId: 0,
      asset: s.asset,
      rawAmountAtoms: part.amount.toString(),
      trancheId: part.trancheId,
      leafHash: hashes[index],
      proof: tree.proofs[index],
    };
  });
  return {
    rootId: effectiveRootId,
    protocolId: protocol.protocolId,
    bucket,
    bucketIndex: BUCKET_INDEX[bucket],
    amountAtoms: amount.toString(),
    userPoolAtoms: userPool.toString(),
    operatorShareAtoms: operatorShare.toString(),
    splitDustAtoms: splitDust.toString(),
    userDustAtoms: userDust.toString(),
    dustAtoms: (splitDust + userDust).toString(),
    totalAtoms: total.toString(),
    leafCount: leaves.length,
    merkleRoot: tree.root,
    assetTotalsHash: keccak256(encodeAbiParameters(ASSET_TOTALS_TYPES, [s.asset, total])),
    leaves,
  };
}

/** Computes one epoch of Proof of Liquidity rewards from a canonical snapshot (contract section 5). */
export function computeEpochRewards(input: unknown): EpochRewards {
  const s = parseSnapshot(input);
  const snapshotHash = hashText(canonicalJson(input));
  let contributionTotal = ZERO;
  for (const protocol of s.protocols) contributionTotal += protocol.contribution;
  const base = {
    engineVersion: s.engineVersion,
    designVersion: DESIGN_VERSION,
    chainId: s.chainId,
    epochId: s.epochId,
    blockRange: { fromBlock: s.fromBlock, toBlock: s.toBlock },
    snapshotHash,
    calculationVersion: hashText(s.engineVersion),
    rightsVersion: hashText(s.rightsVersion),
    eligibilityVersion: hashText(s.eligibilityVersion),
  } as const;

  const paused = (reason: PauseReason): EpochRewards => freezeDeep({
    ...base,
    status: 'paused' as const,
    pauseReason: reason,
    contributionAtoms: contributionTotal.toString(),
    effectivePriceScaled: null,
    marketTermAtoms: '0',
    navTermAtoms: '0',
    eAppAtoms: '0',
    bindingTerm: 'paused' as const,
    weights: [],
    protocols: [],
    retainedAtoms: '0',
    launchUnusedAtoms: s.launchAppBudget.toString(),
    roots: [],
    proposals: [],
  });
  if (s.market === null) return paused('market-price-unavailable');
  if (s.toBlock - (s.marketBlock as number) > s.maxAgeBlocks) return paused('market-price-stale');
  if (s.nav === null) return paused('nav-unavailable');
  if (s.toBlock - (s.navBlock as number) > s.maxAgeBlocks) return paused('nav-stale');

  const effectivePrice = s.market > s.nav ? s.market : s.nav;
  const marketTerm = mulDiv(contributionTotal * s.marketCapBps * s.priceScale, s.potUnit, BPS * s.stablecoinUnit * effectivePrice);
  const navTerm = mulDiv(contributionTotal * s.navCapBps * s.priceScale, s.potUnit, BPS * s.stablecoinUnit * s.nav);
  let eApp = s.appBudget;
  if (marketTerm < eApp) eApp = marketTerm;
  if (navTerm < eApp) eApp = navTerm;
  const bindingTerm: BindingTerm = eApp === s.appBudget ? 'budget' : eApp === navTerm ? 'nav' : 'market';

  const weights = s.protocols.map(protocol => {
    let historySum = ZERO;
    for (const value of protocol.history) historySum += value;
    const mean = protocol.history.length > 0 ? historySum / BigInt(protocol.history.length) : protocol.contribution;
    const weight = (WEIGHT_CURRENT_BPS * protocol.contribution + WEIGHT_HISTORY_BPS * mean) / BPS;
    return { protocolId: protocol.protocolId, contribution: protocol.contribution, mean, weight };
  });
  let weightSum = ZERO;
  for (const row of weights) weightSum += row.weight;
  const singleCap = mulDiv(eApp, BigInt(s.singleDappCapBps), BPS);
  const raw = new Map<number, bigint>();
  const rewards = new Map<number, bigint>();
  for (const row of weights) {
    const share = weightSum > ZERO ? mulDiv(eApp, row.weight, weightSum) : ZERO;
    raw.set(row.protocolId, share);
    rewards.set(row.protocolId, share < singleCap ? share : singleCap);
  }
  const affiliated = s.protocols.filter(protocol => protocol.affiliated);
  let group = ZERO;
  for (const protocol of affiliated) group += rewards.get(protocol.protocolId) as bigint;
  const groupCap = mulDiv(eApp, BigInt(s.affiliatedCapBps), BPS);
  if (group > groupCap) {
    for (const protocol of affiliated) {
      rewards.set(protocol.protocolId, mulDiv(rewards.get(protocol.protocolId) as bigint, groupCap, group));
    }
  }
  let rewardSum = ZERO;
  for (const value of rewards.values()) rewardSum += value;
  const retained = eApp - rewardSum;
  const launchFill = s.launchAppProtocolId === null ? ZERO : retained < s.launchAppBudget ? retained : s.launchAppBudget;

  const roots: RewardRoot[] = [];
  const proposals: RootProposal[] = [];
  let nextRootId = s.nextRootId;
  const protocolRows = s.protocols.map(protocol => {
    const fill = protocol.protocolId === s.launchAppProtocolId ? launchFill : ZERO;
    const reward = rewards.get(protocol.protocolId) as bigint;
    for (const [bucket, amount] of [['App', reward], ['LaunchApp', fill]] as const) {
      if (amount === ZERO) continue;
      const root = buildRoot(s, protocol, bucket, amount, nextRootId);
      roots.push(root);
      if (root.leafCount === 0) continue;
      nextRootId += 1;
      proposals.push({
        rootId: root.rootId,
        epochId: s.epochId,
        protocolId: protocol.protocolId,
        bucket: root.bucketIndex,
        total: root.totalAtoms,
        leafCount: root.leafCount,
        merkleRoot: root.merkleRoot,
        snapshotHash,
        calculationVersion: base.calculationVersion,
        rightsVersion: base.rightsVersion,
        eligibilityVersion: base.eligibilityVersion,
        scheduleId: s.scheduleId,
        expectedLedgerVersion: s.ledgerVersion,
      });
    }
    return {
      protocolId: protocol.protocolId,
      rawShareAtoms: (raw.get(protocol.protocolId) as bigint).toString(),
      effectiveCapBps: protocol.affiliated ? s.affiliatedCapBps : s.singleDappCapBps,
      cappedRewardAtoms: reward.toString(),
      launchFillAtoms: fill.toString(),
    };
  });

  return freezeDeep({
    ...base,
    status: 'computed' as const,
    pauseReason: null,
    contributionAtoms: contributionTotal.toString(),
    effectivePriceScaled: effectivePrice.toString(),
    marketTermAtoms: marketTerm.toString(),
    navTermAtoms: navTerm.toString(),
    eAppAtoms: eApp.toString(),
    bindingTerm,
    weights: weights.map(row => ({
      protocolId: row.protocolId,
      contributionAtoms: row.contribution.toString(),
      historyMeanAtoms: row.mean.toString(),
      weightAtoms: row.weight.toString(),
    })),
    protocols: protocolRows,
    retainedAtoms: retained.toString(),
    launchUnusedAtoms: (s.launchAppBudget - launchFill).toString(),
    roots,
    proposals,
  });
}
