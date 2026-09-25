/**
 * Distribution Engine (K3-1, off-chain half): a period's operating surplus turned into a Merkle root.
 *
 * Pure functions over plain values: no clock, no network, no storage, no randomness. The same snapshot gives the
 * same root on any machine, which is what lets a third party rebuild it and check the operator's work
 * (P3-PARTNER-DISTRIBUTION-CONTRACT section 6).
 *
 * The rounding rule is fixed and stated, because it is the part people argue about afterwards:
 *
 *   1. Across beneficiaries, each share is `floor(budget × weight / totalWeight)`. **Nothing is redistributed.**
 *      Everything the floors left behind is the period's remainder, on its own line, per asset. A largest-
 *      remainder method would make one House's amount depend on another's and make a single-row correction
 *      impossible to audit.
 *   2. Within one beneficiary, a share is split into tranches by bps, and the **last tranche takes the rounding**
 *      so the tranches add up to that beneficiary's share exactly. That is its own money either way, so no
 *      beneficiary is affected by another's split.
 *
 * An allocation of zero is not written: a leaf worth nothing would still take a bitmap slot and a proof.
 */
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { merkle, pair } from '../eligibility-service/index';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// The project targets below ES2020, so bigint literals are written the long way throughout.
const BPS = BigInt(10_000);

export type BudgetLine = Readonly<{ asset: string; amount: string }>;
export type WeightRow = Readonly<{ houseId: number; beneficiary: string; weight: string }>;
export type TrancheRule = Readonly<{ delaySeconds: number; bps: number }>;

export type DistributionInput = Readonly<{
  chainId: number;
  /** The `PartnerDistributor` these leaves are for; it is inside every leaf, so a proof cannot travel. */
  distributor: string;
  rootId: number;
  epochId: number;
  /** The published version of these rules; it goes on chain beside the root. */
  calculationVersion: string;
  budgets: readonly BudgetLine[];
  weights: readonly WeightRow[];
  tranches: readonly TrancheRule[];
}>;

export type Allocation = Readonly<{
  allocationId: number;
  beneficiary: string;
  houseId: number;
  asset: string;
  amount: string;
  trancheId: number;
  leaf: string;
  proof: readonly string[];
}>;

export type DistributionLine = Readonly<{
  asset: string;
  declaredTotal: string;
  leafTotal: string;
  remainder: string;
}>;

export type DistributionSet = Readonly<{
  root: string;
  leafCount: number;
  calculationVersion: string;
  lines: readonly DistributionLine[];
  allocations: readonly Allocation[];
}>;

export class DistributionError extends Error {
  constructor(public readonly code:
    | 'INVALID_INPUT' | 'INVALID_ASSET' | 'DUPLICATE_ASSET' | 'INVALID_WEIGHT'
    | 'DUPLICATE_BENEFICIARY' | 'INVALID_TRANCHES' | 'NO_WEIGHT') {
    super('The distribution input is invalid.');
    this.name = 'DistributionError';
  }
}

function fail(code: ConstructorParameters<typeof DistributionError>[0]): never {
  throw new DistributionError(code);
}

/** `keccak256(bytes.concat(keccak256(abi.encode(...))))` — the shape `PartnerDistributor.leafHash` verifies. */
export function distributionLeaf(input: Readonly<{
  chainId: number; distributor: string; rootId: number; allocationId: number;
  beneficiary: string; houseId: number; asset: string; amount: bigint; trancheId: number;
}>): string {
  if (!ADDRESS.test(input.distributor) || !ADDRESS.test(input.beneficiary) || !ADDRESS.test(input.asset)) {
    fail('INVALID_ASSET');
  }
  const inner = keccak256(encodeAbiParameters(
    [
      { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' },
      { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' },
    ],
    [
      BigInt(input.chainId), input.distributor.toLowerCase() as Hex, BigInt(input.rootId), BigInt(input.allocationId),
      input.beneficiary.toLowerCase() as Hex, BigInt(input.houseId), input.asset.toLowerCase() as Hex,
      input.amount, BigInt(input.trancheId),
    ],
  ));
  return keccak256(inner);
}

function readAmount(value: string, code: ConstructorParameters<typeof DistributionError>[0]): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) fail(code);
  return BigInt(value);
}

function readTranches(tranches: readonly TrancheRule[]): readonly TrancheRule[] {
  if (!Array.isArray(tranches) || tranches.length === 0) fail('INVALID_TRANCHES');
  let total = 0;
  let previous = -1;
  for (const tranche of tranches) {
    if (!Number.isSafeInteger(tranche.bps) || tranche.bps <= 0) fail('INVALID_TRANCHES');
    if (!Number.isSafeInteger(tranche.delaySeconds) || tranche.delaySeconds < 0) fail('INVALID_TRANCHES');
    if (tranche.delaySeconds <= previous && previous !== -1) fail('INVALID_TRANCHES');
    previous = tranche.delaySeconds;
    total += tranche.bps;
  }
  if (total !== Number(BPS)) fail('INVALID_TRANCHES');
  return tranches;
}

/**
 * Builds a period's distribution: the allocations, their leaves, the root, and — per asset — what the budget
 * was, what the leaves add up to, and what the rounding left behind.
 */
export function buildDistribution(input: DistributionInput): DistributionSet {
  if (typeof input !== 'object' || input === null) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.rootId) || input.rootId <= 0) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.epochId) || input.epochId <= 0) fail('INVALID_INPUT');
  if (typeof input.calculationVersion !== 'string' || input.calculationVersion.length === 0) fail('INVALID_INPUT');
  if (!ADDRESS.test(input.distributor)) fail('INVALID_ASSET');
  if (!Array.isArray(input.budgets) || input.budgets.length === 0) fail('INVALID_INPUT');
  const tranches = readTranches(input.tranches);

  const seenAsset = new Set<string>();
  const budgets = input.budgets.map(line => {
    if (!ADDRESS.test(line.asset)) fail('INVALID_ASSET');
    const asset = line.asset.toLowerCase();
    if (seenAsset.has(asset)) fail('DUPLICATE_ASSET');
    seenAsset.add(asset);
    const amount = readAmount(line.amount, 'INVALID_INPUT');
    if (amount === BigInt(0)) fail('INVALID_INPUT');
    return { asset, amount };
  });

  const seenBeneficiary = new Set<string>();
  const weights = input.weights.map(row => {
    if (!ADDRESS.test(row.beneficiary)) fail('INVALID_ASSET');
    if (!Number.isSafeInteger(row.houseId) || row.houseId <= 0) fail('INVALID_WEIGHT');
    const beneficiary = row.beneficiary.toLowerCase();
    if (seenBeneficiary.has(beneficiary)) fail('DUPLICATE_BENEFICIARY');
    seenBeneficiary.add(beneficiary);
    return { houseId: row.houseId, beneficiary, weight: readAmount(row.weight, 'INVALID_WEIGHT') };
  });
  const totalWeight = weights.reduce((sum, row) => sum + row.weight, BigInt(0));
  if (totalWeight === BigInt(0)) fail('NO_WEIGHT');

  // ---- the shares, then the tranches ----
  const draft: { allocationId: number; beneficiary: string; houseId: number; asset: string; amount: bigint; trancheId: number }[] = [];
  const lines: DistributionLine[] = [];
  let allocationId = 0;
  for (const budget of budgets) {
    let distributed = BigInt(0);
    for (const row of weights) {
      const share = (budget.amount * row.weight) / totalWeight;
      if (share === BigInt(0)) continue;
      distributed += share;
      allocationId += 1;
      let placed = BigInt(0);
      tranches.forEach((tranche, trancheId) => {
        const part = trancheId === tranches.length - 1 ? share - placed : (share * BigInt(tranche.bps)) / BPS;
        placed += part;
        if (part === BigInt(0)) return;
        draft.push({
          allocationId,
          beneficiary: row.beneficiary,
          houseId: row.houseId,
          asset: budget.asset,
          amount: part,
          trancheId,
        });
      });
    }
    lines.push({
      asset: budget.asset,
      declaredTotal: budget.amount.toString(),
      leafTotal: distributed.toString(),
      remainder: (budget.amount - distributed).toString(),
    });
  }

  const leaves = draft.map(item => distributionLeaf({
    chainId: input.chainId,
    distributor: input.distributor,
    rootId: input.rootId,
    allocationId: item.allocationId,
    beneficiary: item.beneficiary,
    houseId: item.houseId,
    asset: item.asset,
    amount: item.amount,
    trancheId: item.trancheId,
  }));
  const { root, proofs } = merkle(leaves);

  return Object.freeze({
    root,
    leafCount: leaves.length,
    calculationVersion: input.calculationVersion,
    lines: Object.freeze(lines.map(line => Object.freeze(line))),
    allocations: Object.freeze(draft.map((item, index) => Object.freeze({
      allocationId: item.allocationId,
      beneficiary: item.beneficiary,
      houseId: item.houseId,
      asset: item.asset,
      amount: item.amount.toString(),
      trancheId: item.trancheId,
      leaf: leaves[index],
      proof: proofs[index],
    }))),
  });
}

/** Checks a proof the way `PartnerDistributor` does, so a set can be verified before it is published. */
export function verifyDistribution(leaf: string, proof: readonly string[], root: string): boolean {
  let node = leaf;
  for (const sibling of proof) node = pair(node, sibling);
  return node === root;
}
