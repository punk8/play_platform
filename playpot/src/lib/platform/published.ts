import { readFileSync } from 'node:fs';
import { and, desc, eq } from 'drizzle-orm';
import { db, hasDatabase } from '@/lib/db';
import { eligibilityAttestations, partnerAllocations } from './schema';

/**
 * Sets the operator publishes for wallets to act on: the founding sale's eligibility attestations and the partner
 * (operating) distribution allocations. Each entry is only what a wallet needs to present on chain (the cap or
 * amount, the tranche and the Merkle proof), never the decisions behind it.
 *
 * Where they live: Postgres in production (written by the operator's publishing step), a JSON file for local work
 * (`PLATFORM_ELIGIBILITY_FILE`, `PLATFORM_DISTRIBUTION_FILE`). A file on the build machine is not part of a
 * serverless deployment, which is why a file-only route could publish nothing once deployed.
 */

const ADDRESS = /^0x[0-9a-f]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const ATOMS = /^(0|[1-9][0-9]*)$/;

export type EligibilityAttestation = Readonly<{ root: string; rulesHash: string; subjectId: string; maxSeats: number; leaf: string; proof: readonly string[] }>;

export type PublishedAllocation = Readonly<{
  rootId: number;
  allocationId: number;
  beneficiary: string;
  houseId: number;
  asset: string;
  amount: string;
  trancheId: number;
  proof: readonly string[];
}>;

export class PublishedSetError extends Error {}

function fail(what: string): never {
  throw new PublishedSetError(`The published set is malformed: ${what}.`);
}

function lower(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value.toLowerCase())) fail(what);
  return (value as string).toLowerCase();
}

function count(value: unknown, what: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) fail(what);
  return value as number;
}

function proofOf(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value)) fail(what);
  return Object.freeze((value as unknown[]).map(node => lower(node, HASH, what)));
}

/** The eligibility set as `build-eligibility-set.ts` writes it; `excluded` and anything else stay with the operator. */
export function parseEligibilitySet(json: unknown): readonly EligibilityAttestation[] {
  if (typeof json !== 'object' || json === null) fail('not an object');
  const set = json as { root?: unknown; rulesHash?: unknown; attestations?: unknown };
  const root = lower(set.root, HASH, 'root');
  const rulesHash = lower(set.rulesHash, HASH, 'rulesHash');
  if (!Array.isArray(set.attestations)) fail('attestations');
  const seen = new Set<string>();
  return Object.freeze((set.attestations as unknown[]).map((raw, i) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const subjectId = lower(item.subjectId, ADDRESS, `attestation ${i} subjectId`);
    if (seen.has(subjectId)) fail(`attestation ${i} repeats ${subjectId}`);
    seen.add(subjectId);
    return Object.freeze({
      root, rulesHash, subjectId,
      maxSeats: count(item.maxSeats, `attestation ${i} maxSeats`, 1),
      leaf: lower(item.leaf, HASH, `attestation ${i} leaf`),
      proof: proofOf(item.proof, `attestation ${i} proof`),
    });
  }));
}

/**
 * A partner distribution set. The root id is assigned on chain when the root is proposed, so the engine's output
 * does not carry it: it is given once for the set (`rootId`) or on each allocation, and a set with neither is
 * refused rather than read as allocations of no root.
 */
export function parsePartnerSet(json: unknown): readonly PublishedAllocation[] {
  if (typeof json !== 'object' || json === null) fail('not an object');
  const set = json as { rootId?: unknown; allocations?: unknown };
  const setRoot = set.rootId === undefined ? null : count(set.rootId, 'rootId', 1);
  if (!Array.isArray(set.allocations)) fail('allocations');
  const seen = new Set<string>();
  return Object.freeze((set.allocations as unknown[]).map((raw, i) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const rootId = item.rootId === undefined ? setRoot : count(item.rootId, `allocation ${i} rootId`, 1);
    if (rootId === null) fail(`allocation ${i} names no root id`);
    const allocationId = count(item.allocationId, `allocation ${i} allocationId`);
    const trancheId = count(item.trancheId, `allocation ${i} trancheId`);
    const key = `${rootId}/${trancheId}/${allocationId}`;
    if (seen.has(key)) fail(`allocation ${i} repeats ${key}`);
    seen.add(key);
    return Object.freeze({
      rootId, allocationId, trancheId,
      beneficiary: lower(item.beneficiary, ADDRESS, `allocation ${i} beneficiary`),
      houseId: count(item.houseId, `allocation ${i} houseId`),
      asset: lower(item.asset, ADDRESS, `allocation ${i} asset`),
      amount: typeof item.amount === 'string' && ATOMS.test(item.amount) ? item.amount : fail(`allocation ${i} amount`),
      proof: proofOf(item.proof, `allocation ${i} proof`),
    });
  }));
}

export interface PublishedStore {
  /** The wallet's attestation under `root` when given, else under the most recently published root; null if absent. */
  eligibilityFor(subject: string, root?: string): Promise<EligibilityAttestation | null>;
  /** Whether any eligibility set is published at all (a wallet missing from one is "not listed", not "none published"). */
  hasEligibility(): Promise<boolean>;
  partnerAllocationsFor(beneficiary: string): Promise<readonly PublishedAllocation[]>;
  hasPartnerAllocations(): Promise<boolean>;
  putEligibility(attestations: readonly EligibilityAttestation[]): Promise<void>;
  putPartnerAllocations(allocations: readonly PublishedAllocation[]): Promise<void>;
}

/** An in-memory store with the same semantics as the Postgres one; used by tests and the file store. */
export function createMemoryPublishedStore(): PublishedStore {
  const eligibility = new Map<string, EligibilityAttestation & { order: number }>();
  const partner = new Map<string, PublishedAllocation>();
  let order = 0;
  return {
    async eligibilityFor(subject, root) {
      const wallet = subject.toLowerCase();
      let wanted = root?.toLowerCase();
      if (wanted === undefined) {
        const latest = [...eligibility.values()].sort((a, b) => b.order - a.order)[0];
        if (!latest) return null;
        wanted = latest.root;
      }
      const found = eligibility.get(`${wanted}/${wallet}`);
      return found ? Object.freeze({ root: found.root, rulesHash: found.rulesHash, subjectId: found.subjectId, maxSeats: found.maxSeats, leaf: found.leaf, proof: found.proof }) : null;
    },
    async hasEligibility() {
      return eligibility.size > 0;
    },
    async partnerAllocationsFor(beneficiary) {
      const wallet = beneficiary.toLowerCase();
      return Object.freeze([...partner.values()].filter(item => item.beneficiary === wallet)
        .sort((a, b) => a.rootId - b.rootId || a.trancheId - b.trancheId || a.allocationId - b.allocationId));
    },
    async hasPartnerAllocations() {
      return partner.size > 0;
    },
    async putEligibility(attestations) {
      order++;
      for (const item of attestations) eligibility.set(`${item.root}/${item.subjectId}`, { ...item, order });
    },
    async putPartnerAllocations(allocations) {
      for (const item of allocations) partner.set(`${item.rootId}/${item.trancheId}/${item.allocationId}`, item);
    },
  };
}

/** The Postgres store; one chain per instance, like the ledger store. */
export function createPgPublishedStore(chainId: number): PublishedStore {
  return {
    async eligibilityFor(subject, root) {
      const wallet = subject.toLowerCase();
      let wanted = root?.toLowerCase();
      if (wanted === undefined) {
        const [latest] = await db().select({ root: eligibilityAttestations.root }).from(eligibilityAttestations)
          .where(eq(eligibilityAttestations.chainId, chainId)).orderBy(desc(eligibilityAttestations.publishedAt)).limit(1);
        if (!latest) return null;
        wanted = latest.root;
      }
      const [row] = await db().select().from(eligibilityAttestations)
        .where(and(eq(eligibilityAttestations.chainId, chainId), eq(eligibilityAttestations.root, wanted), eq(eligibilityAttestations.subjectId, wallet))).limit(1);
      return row ? Object.freeze({ root: row.root, rulesHash: row.rulesHash, subjectId: row.subjectId, maxSeats: row.maxSeats, leaf: row.leaf, proof: row.proof as string[] }) : null;
    },
    async hasEligibility() {
      const [row] = await db().select({ root: eligibilityAttestations.root }).from(eligibilityAttestations).where(eq(eligibilityAttestations.chainId, chainId)).limit(1);
      return Boolean(row);
    },
    async partnerAllocationsFor(beneficiary) {
      const rows = await db().select().from(partnerAllocations)
        .where(and(eq(partnerAllocations.chainId, chainId), eq(partnerAllocations.beneficiary, beneficiary.toLowerCase())));
      return Object.freeze(rows.map(row => Object.freeze({
        rootId: row.rootId, allocationId: row.allocationId, beneficiary: row.beneficiary, houseId: row.houseId,
        asset: row.asset, amount: row.amount, trancheId: row.trancheId, proof: row.proof as string[],
      })).sort((a, b) => a.rootId - b.rootId || a.trancheId - b.trancheId || a.allocationId - b.allocationId));
    },
    async hasPartnerAllocations() {
      const [row] = await db().select({ rootId: partnerAllocations.rootId }).from(partnerAllocations).where(eq(partnerAllocations.chainId, chainId)).limit(1);
      return Boolean(row);
    },
    async putEligibility(attestations) {
      const publishedAt = new Date();
      for (const item of attestations) {
        await db().insert(eligibilityAttestations).values({ chainId, root: item.root, rulesHash: item.rulesHash, subjectId: item.subjectId, maxSeats: item.maxSeats, leaf: item.leaf, proof: [...item.proof], publishedAt })
          .onConflictDoUpdate({
            target: [eligibilityAttestations.chainId, eligibilityAttestations.root, eligibilityAttestations.subjectId],
            set: { rulesHash: item.rulesHash, maxSeats: item.maxSeats, leaf: item.leaf, proof: [...item.proof], publishedAt },
          });
      }
    },
    async putPartnerAllocations(allocations) {
      for (const item of allocations) {
        await db().insert(partnerAllocations).values({ chainId, rootId: item.rootId, trancheId: item.trancheId, allocationId: item.allocationId, beneficiary: item.beneficiary, houseId: item.houseId, asset: item.asset, amount: item.amount, proof: [...item.proof] })
          .onConflictDoUpdate({
            target: [partnerAllocations.chainId, partnerAllocations.rootId, partnerAllocations.trancheId, partnerAllocations.allocationId],
            set: { beneficiary: item.beneficiary, houseId: item.houseId, asset: item.asset, amount: item.amount, proof: [...item.proof] },
          });
      }
    },
  };
}

/** Local files, read on every request (they are small); malformed files throw `PublishedSetError`. */
export function createFilePublishedStore(files: Readonly<{ eligibility?: string; distribution?: string }>): PublishedStore {
  const load = async () => {
    const store = createMemoryPublishedStore();
    if (files.eligibility) await store.putEligibility(parseEligibilitySet(JSON.parse(readFileSync(files.eligibility, 'utf8'))));
    if (files.distribution) await store.putPartnerAllocations(parsePartnerSet(JSON.parse(readFileSync(files.distribution, 'utf8'))));
    return store;
  };
  return {
    eligibilityFor: async (subject, root) => (await load()).eligibilityFor(subject, root),
    hasEligibility: async () => Boolean(files.eligibility),
    partnerAllocationsFor: async beneficiary => (await load()).partnerAllocationsFor(beneficiary),
    hasPartnerAllocations: async () => Boolean(files.distribution),
    putEligibility: async () => { throw new Error('File-backed published sets are read-only.'); },
    putPartnerAllocations: async () => { throw new Error('File-backed published sets are read-only.'); },
  };
}

/**
 * Explicit local files win (they are how a person points a local build at a rehearsal's output); otherwise the
 * database; otherwise null, and the routes answer "nothing published".
 */
export function resolvePublishedStore(chainId: number): PublishedStore | null {
  const eligibility = process.env.PLATFORM_ELIGIBILITY_FILE || undefined;
  const distribution = process.env.PLATFORM_DISTRIBUTION_FILE || undefined;
  if (eligibility || distribution) return createFilePublishedStore({ eligibility, distribution });
  return hasDatabase() ? createPgPublishedStore(chainId) : null;
}
