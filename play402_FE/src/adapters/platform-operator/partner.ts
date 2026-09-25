/**
 * The partner distribution publisher's decisions (K3-1): a closed epoch's operating distribution, weighted by the
 * seat power each House earned in it and paid out of what the reserve holds.
 *
 * The engine (`distribution-engine`) does the arithmetic and the rounding; this file decides which epoch, turns the
 * chain's figures into the engine's input, and fixes the snapshot hash that goes on chain beside the root, so a
 * third party can rebuild both from the same reads.
 *
 * Pure: `partner-chain.ts` reads and sends.
 */
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import type { DistributionInput, DistributionSet } from '../distribution-engine/index';

export type PartnerJobConfig = Readonly<{
  /** The assets the reserve distributes; each is budgeted at the reserve's whole balance of it. */
  assets: readonly string[];
  /** The manager's vesting schedule id, and the share of each beneficiary's amount per tranche of it. */
  scheduleId: number;
  tranchesBps: readonly number[];
  calculationVersion: string;
  rightsVersion: string;
  graceSeconds: number;
  publish: Readonly<{ kind: 'postgres'; databaseUrlEnv: string } | { kind: 'file'; path: string }>;
}>;

export class PartnerConfigError extends Error {}

export function checkPartnerConfig(input: unknown): PartnerJobConfig {
  const c = input as PartnerJobConfig;
  const fail = (what: string): never => { throw new PartnerConfigError(`jobs.partner: ${what}`); };
  if (!c || typeof c !== 'object') fail('must be an object');
  if (!Array.isArray(c.assets) || c.assets.length === 0 || c.assets.some(a => !/^0x[0-9a-fA-F]{40}$/.test(a))) fail('assets must list at least one address');
  if (!Number.isSafeInteger(c.scheduleId) || c.scheduleId < 1) fail('scheduleId must be a registered schedule');
  if (!Array.isArray(c.tranchesBps) || c.tranchesBps.length === 0 || c.tranchesBps.some(b => !Number.isSafeInteger(b) || b <= 0) || c.tranchesBps.reduce((s, b) => s + b, 0) !== 10_000) {
    fail('tranchesBps must be positive shares adding up to 10000');
  }
  for (const key of ['calculationVersion', 'rightsVersion'] as const) {
    if (typeof c[key] !== 'string' || c[key].length === 0 || c[key].length > 31) fail(`${key} must be 1 to 31 characters (it is stored as bytes32)`);
  }
  if (!Number.isSafeInteger(c.graceSeconds) || c.graceSeconds < 0) fail('graceSeconds must be zero or more');
  if (!c.publish || (c.publish.kind !== 'postgres' && c.publish.kind !== 'file')) fail('publish must be postgres or file');
  return c;
}

export type HouseRead = Readonly<{ houseId: number; owner: string; power: bigint }>;

/**
 * The engine input: every House with power in the epoch, weighted by that power; every asset budgeted at the
 * reserve's balance; the manager's schedule split by the configured shares. A House with no power is left out
 * rather than given a zero leaf.
 */
export function buildPartnerInput(input: Readonly<{
  chainId: number; distributor: string; rootId: number; epochId: number; calculationVersion: string;
  budgets: readonly Readonly<{ asset: string; amount: bigint }>[]; houses: readonly HouseRead[];
  scheduleDelays: readonly number[]; tranchesBps: readonly number[];
}>): DistributionInput {
  if (input.scheduleDelays.length !== input.tranchesBps.length) {
    throw new PartnerConfigError(`the schedule has ${input.scheduleDelays.length} tranches and the configuration splits into ${input.tranchesBps.length}`);
  }
  return {
    chainId: input.chainId,
    distributor: input.distributor.toLowerCase(),
    rootId: input.rootId,
    epochId: input.epochId,
    calculationVersion: input.calculationVersion,
    budgets: input.budgets.map(b => ({ asset: b.asset.toLowerCase(), amount: b.amount.toString() })),
    weights: input.houses.filter(h => h.power > BigInt(0)).map(h => ({ houseId: h.houseId, beneficiary: h.owner.toLowerCase(), weight: h.power.toString() })),
    tranches: input.scheduleDelays.map((delaySeconds, i) => ({ delaySeconds, bps: input.tranchesBps[i] })),
  };
}

/** What the root was computed from, hashed: the epoch, every House's owner and power, and every budget. */
export function partnerSnapshotHash(epochId: number, houses: readonly HouseRead[], budgets: readonly Readonly<{ asset: string; amount: bigint }>[]): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'uint64' }, { type: 'uint256[]' }, { type: 'address[]' }, { type: 'uint256[]' }, { type: 'address[]' }, { type: 'uint256[]' }],
    [
      BigInt(epochId), houses.map(h => BigInt(h.houseId)), houses.map(h => h.owner.toLowerCase() as Hex), houses.map(h => h.power),
      budgets.map(b => b.asset.toLowerCase() as Hex), budgets.map(b => b.amount),
    ],
  ));
}

/** The claim set the site reads (`playpot/src/lib/platform/published.ts`): one row per leaf, with its root. */
export function publishedAllocations(rootId: number, set: DistributionSet): readonly Readonly<Record<string, unknown>>[] {
  return set.allocations.map(a => ({ rootId, allocationId: a.allocationId, trancheId: a.trancheId, beneficiary: a.beneficiary, houseId: a.houseId, asset: a.asset, amount: a.amount, proof: a.proof }));
}

export type PartnerStage = 'built' | 'proposed' | 'funded' | 'published' | 'empty';
export type PartnerRecord = Readonly<{ epochId: number; rootId: number; stage: PartnerStage; snapshotHash: Hex; set: DistributionSet; confirmFile?: string }>;

export type PartnerAction = Readonly<{ kind: 'wait' | 'settle' | 'build' | 'propose' | 'fund' | 'publish' | 'none'; reason: string }>;

/** What the step does next for the last closed epoch, from the chain's view of its root and the operator's record. */
export function decidePartnerStep(input: Readonly<{
  currentEpoch: number; epochEnd: number; now: number; graceSeconds: number;
  rootOfEpoch: number; rootStatus: 'proposed' | 'funded' | 'confirmed' | 'voided' | null;
  record: PartnerRecord | null; settled: boolean;
}>): PartnerAction {
  const target = input.currentEpoch - 1;
  if (target < 1) return { kind: 'none', reason: 'no epoch has closed yet' };
  if (input.now < input.epochEnd + input.graceSeconds) return { kind: 'wait', reason: `epoch ${target} closed ${input.now - input.epochEnd}s ago; waiting ${input.graceSeconds}s before reading it` };
  const record = input.record && input.record.epochId === target ? input.record : null;
  if (input.rootOfEpoch !== 0) {
    if (!record || record.rootId !== input.rootOfEpoch) return { kind: 'none', reason: `epoch ${target} has root #${input.rootOfEpoch} (${input.rootStatus}) that this operator did not build` };
    if (input.rootStatus === 'proposed') return { kind: 'fund', reason: `root #${record.rootId} is proposed and not yet funded` };
    if ((input.rootStatus === 'funded' || input.rootStatus === 'confirmed') && record.stage !== 'published') return { kind: 'publish', reason: `root #${record.rootId} is funded; its claims are not published yet` };
    return { kind: 'none', reason: `epoch ${target} is done: root #${record.rootId} is ${input.rootStatus}` };
  }
  // Every share of what the reserve held rounded to zero (a remainder an earlier root left behind, say): there is no
  // root, and the contract refuses an empty one. The balance stays in the reserve and a later epoch budgets it. A
  // record an earlier version saved as built, with no leaf, is the same case.
  if (record && (record.stage === 'empty' || record.set.leafCount === 0)) {
    return { kind: 'none', reason: `epoch ${target} has nothing to distribute: every share of the reserve's balance rounded to zero, and it stays in the reserve` };
  }
  if (!input.settled) return { kind: 'settle', reason: `epoch ${target}'s seat power is not settled for every position yet` };
  if (record && record.stage === 'built') return { kind: 'propose', reason: `root #${record.rootId} is built and not yet proposed` };
  return { kind: 'build', reason: `epoch ${target} has closed and has no root` };
}
