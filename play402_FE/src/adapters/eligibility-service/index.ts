/**
 * Eligibility service (K2-5, off chain half): the attestation set that an eligibility version points at.
 *
 * What goes on chain is a version, a root and the hash of the rules the set was built under. What stays here is
 * every sensitive input — a region decision, a KYC outcome, an asset restriction — and none of it appears in a
 * leaf, a proof or an event (P3-SEAT-POWER-CONTRACT section 6, PLATFORM-LEGAL-CHECKLIST section 2).
 *
 * **Default deny.** A subject that is not in the set has no attestation; an empty set has no root, so nothing can
 * bind to it. Until the legal answers arrive (D-K7), a set built from no decisions is empty by construction, not
 * by a flag someone could forget to turn on.
 *
 * Pure functions over plain values: no clock, no network, no storage, no randomness. The same input gives the
 * same root on any machine, which is what lets a third party rebuild and check it.
 */
import { encodeAbiParameters, keccak256, stringToHex, type Hex } from 'viem';

export type Decision = 'allow' | 'deny';

/** One subject's decisions, as the service that made them recorded them. Nothing here reaches the chain. */
export type SubjectInput = Readonly<{
  /** The subject identifier: a wallet, or the id a group of wallets was merged into. */
  subjectId: string;
  /** The region decision. Anything but `allow` keeps the subject out of the set. */
  region: Decision;
  /** The KYC outcome, when the rules require one. */
  kyc: Decision | 'not-required';
  /** Largest number of seats this subject may take in the sale; 0 keeps it out of a sale set. */
  maxSeats: number;
  /** Assets this subject may receive, lower-case addresses. An empty list is allowed: it means "none yet". */
  assets: readonly string[];
}>;

export type RulesInput = Readonly<{
  /** The published rules these decisions were made under; its hash goes on chain beside the root. */
  rulesVersion: string;
  /** Whether a KYC outcome is required for a subject to be in the set at all. */
  kycRequired: boolean;
  /** The kind of set: a sale list caps seats, a distribution list carries asset eligibility. */
  purpose: 'sale' | 'distribution';
}>;

export type Attestation = Readonly<{
  subjectId: string;
  maxSeats: number;
  assets: readonly string[];
  leaf: string;
  proof: readonly string[];
}>;

export type AttestationSet = Readonly<{
  rulesHash: string;
  /** `0x00…0` when the set is empty: nothing can bind to it, and the contract refuses a zero root. */
  root: string;
  size: number;
  attestations: readonly Attestation[];
  /** Subjects that were considered and left out, with the reason — for the operator, never for the chain. */
  excluded: readonly Readonly<{ subjectId: string; reason: string }>[];
}>;

const ZERO = `0x${'00'.repeat(32)}` as Hex;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SUBJECT = /^[0-9a-zA-Z:_-]{1,128}$/;

export class EligibilityError extends Error {
  constructor(public readonly code: 'INVALID_RULES' | 'INVALID_SUBJECT' | 'DUPLICATE_SUBJECT') {
    super('The eligibility input is invalid.');
    this.name = 'EligibilityError';
  }
}

function fail(code: 'INVALID_RULES' | 'INVALID_SUBJECT' | 'DUPLICATE_SUBJECT'): never {
  throw new EligibilityError(code);
}

/** `keccak256(abi.encode(subject, maxSeats))` — the shape `GenesisSale` verifies, byte for byte. */
export function saleLeaf(subjectId: string, maxSeats: number): string {
  if (!ADDRESS.test(subjectId)) fail('INVALID_SUBJECT');
  // An address has no case on chain: the canonical form is lower case, so a checksummed spelling of the same
  // subject gives the same leaf rather than a different one or an error.
  return keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [subjectId.toLowerCase() as Hex, BigInt(maxSeats)]),
  );
}

/** A distribution leaf commits to the subject and to the assets it may receive, in the order given. */
export function distributionLeaf(subjectId: string, assets: readonly string[]): string {
  for (const asset of assets) if (!ADDRESS.test(asset)) fail('INVALID_SUBJECT');
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address[]' }],
    [keccak256(stringToHex(subjectId)), assets.map(asset => asset.toLowerCase() as Hex)],
  ));
}

/** The ordered-pair hash the contracts use: `keccak256(abi.encode(lo, hi))`. */
export function pair(a: string, b: string): string {
  const [lo, hi] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [lo as Hex, hi as Hex]));
}

function readRules(rules: RulesInput): RulesInput {
  if (typeof rules !== 'object' || rules === null) fail('INVALID_RULES');
  if (typeof rules.rulesVersion !== 'string' || rules.rulesVersion.length === 0 || rules.rulesVersion.length > 128) fail('INVALID_RULES');
  if (typeof rules.kycRequired !== 'boolean') fail('INVALID_RULES');
  if (rules.purpose !== 'sale' && rules.purpose !== 'distribution') fail('INVALID_RULES');
  return Object.freeze({ ...rules, assets: undefined } as unknown as RulesInput);
}

/** Why a subject is not in the set, or null when it is. Order matters only for the message. */
function exclusionReason(subject: SubjectInput, rules: RulesInput): string | null {
  if (subject.region !== 'allow') return 'region';
  if (rules.kycRequired && subject.kyc !== 'allow') return 'kyc';
  if (rules.purpose === 'sale' && subject.maxSeats <= 0) return 'no seat allowance';
  return null;
}

/**
 * Builds the attestation set: the leaves of every subject the rules admit, the Merkle root over them, and the
 * reason every other subject was left out. An empty set has the zero root, which the chain refuses.
 */
export function buildAttestationSet(rules: RulesInput, subjects: readonly SubjectInput[]): AttestationSet {
  const checked = readRules(rules);
  const rulesHash = keccak256(stringToHex(`${checked.purpose}:${checked.rulesVersion}:${checked.kycRequired ? 'kyc' : 'no-kyc'}`));
  const seen = new Set<string>();
  const included: { subject: SubjectInput; leaf: string }[] = [];
  const excluded: { subjectId: string; reason: string }[] = [];
  for (const subject of subjects) {
    if (typeof subject !== 'object' || subject === null) fail('INVALID_SUBJECT');
    if (typeof subject.subjectId !== 'string' || !SUBJECT.test(subject.subjectId)) fail('INVALID_SUBJECT');
    if (!Number.isSafeInteger(subject.maxSeats) || subject.maxSeats < 0) fail('INVALID_SUBJECT');
    if (!Array.isArray(subject.assets)) fail('INVALID_SUBJECT');
    const key = subject.subjectId.toLowerCase();
    if (seen.has(key)) fail('DUPLICATE_SUBJECT');
    seen.add(key);
    const reason = exclusionReason(subject, checked);
    if (reason !== null) {
      excluded.push({ subjectId: subject.subjectId, reason });
      continue;
    }
    const leaf = checked.purpose === 'sale'
      ? saleLeaf(subject.subjectId, subject.maxSeats)
      : distributionLeaf(subject.subjectId, subject.assets);
    included.push({ subject, leaf });
  }
  // The order of the leaves is the order the subjects were given, so the same list always gives the same root.
  const leaves = included.map(item => item.leaf);
  const { root, proofs } = merkle(leaves);
  return Object.freeze({
    rulesHash,
    root,
    size: leaves.length,
    attestations: Object.freeze(included.map((item, index) => Object.freeze({
      subjectId: item.subject.subjectId,
      maxSeats: item.subject.maxSeats,
      assets: Object.freeze([...item.subject.assets]),
      leaf: item.leaf,
      proof: Object.freeze(proofs[index]),
    }))),
    excluded: Object.freeze(excluded.map(item => Object.freeze(item))),
  });
}

/** An ordered-pair Merkle tree; an odd node is carried up unchanged, as the contracts' verification expects. */
export function merkle(leaves: readonly string[]): Readonly<{ root: string; proofs: readonly (readonly string[])[] }> {
  if (leaves.length === 0) return Object.freeze({ root: ZERO, proofs: Object.freeze([]) });
  const proofs: string[][] = leaves.map(() => []);
  let level = [...leaves];
  let indexes = leaves.map((_, index) => [index]);
  while (level.length > 1) {
    const next: string[] = [];
    const nextIndexes: number[][] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) {
        next.push(level[i]);
        nextIndexes.push(indexes[i]);
        continue;
      }
      for (const index of indexes[i]) proofs[index].push(level[i + 1]);
      for (const index of indexes[i + 1]) proofs[index].push(level[i]);
      next.push(pair(level[i], level[i + 1]));
      nextIndexes.push([...indexes[i], ...indexes[i + 1]]);
    }
    level = next;
    indexes = nextIndexes;
  }
  return Object.freeze({ root: level[0], proofs: Object.freeze(proofs.map(proof => Object.freeze(proof))) });
}

/** Checks a proof the way the contracts do, so a set can be verified before it is published. */
export function verify(leaf: string, proof: readonly string[], root: string): boolean {
  let node = leaf;
  for (const sibling of proof) node = pair(node, sibling);
  return node === root;
}
