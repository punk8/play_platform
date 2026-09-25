import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFilePublishedStore, createMemoryPublishedStore, parseEligibilitySet, parsePartnerSet, PublishedSetError } from '../src/lib/platform/published.ts';

const A = '0x3fd79740a31e87efeff402a082accfe6dbf485e6';
const B = '0xbf557dc29b226f553bcb8bed9d4fde92320530ed';
const ASSET = '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0';
const hash = n => `0x${n.toString(16).padStart(64, '0')}`;

/** The shape `build-eligibility-set.ts` writes, including the operator-only `excluded` list. */
const eligibilitySet = (root = hash(1)) => ({
  rulesHash: hash(2), root, size: 2,
  attestations: [
    { subjectId: A.toUpperCase().replace('0X', '0x'), maxSeats: 400, assets: [], leaf: hash(3), proof: [hash(4)] },
    { subjectId: B, maxSeats: 10, assets: [], leaf: hash(4), proof: [hash(3)] },
  ],
  excluded: [{ subjectId: '0x0000000000000000000000000000000000000001', reason: 'kept by the operator' }],
});

/** The K3-7 stage-3 output: the engine's allocations, which do not know the on-chain root id. */
const partnerSet = extra => ({
  root: hash(9), leafCount: 2, calculationVersion: 'distribution-engine-v1',
  allocations: [
    { allocationId: 1, beneficiary: A, houseId: 1, asset: ASSET, amount: '600266785', trancheId: 0, leaf: hash(5), proof: [hash(6)] },
    { allocationId: 2, beneficiary: B, houseId: 2, asset: ASSET, amount: '399733214', trancheId: 0, leaf: hash(6), proof: [hash(5)] },
  ],
  ...extra,
});

test('PS01 an eligibility set keeps only what a wallet presents; the operator\'s exclusions never leave it', () => {
  const parsed = parseEligibilitySet(eligibilitySet());
  assert.equal(parsed.length, 2);
  assert.deepEqual(Object.keys(parsed[0]).sort(), ['leaf', 'maxSeats', 'proof', 'root', 'rulesHash', 'subjectId']);
  assert.equal(parsed[0].subjectId, A, 'addresses are normalised to lower case');
  assert.doesNotMatch(JSON.stringify(parsed), /kept by the operator|excluded/);
});

test('PS02 malformed eligibility sets are refused, not half-served', () => {
  for (const broken of [
    { ...eligibilitySet(), root: 'nope' },
    { ...eligibilitySet(), attestations: [{ subjectId: A, maxSeats: 0, leaf: hash(1), proof: [] }] },
    { ...eligibilitySet(), attestations: [{ subjectId: A, maxSeats: 1, leaf: hash(1), proof: [] }, { subjectId: A, maxSeats: 1, leaf: hash(2), proof: [] }] },
    { ...eligibilitySet(), attestations: [{ subjectId: A, maxSeats: 1, leaf: hash(1), proof: ['0x12'] }] },
  ]) assert.throws(() => parseEligibilitySet(broken), PublishedSetError);
});

test('PS03 a partner set with no root id is refused; one given for the set applies to every allocation', () => {
  assert.throws(() => parsePartnerSet(partnerSet()), /names no root id/, 'the K3-7 file as written would have been read as allocations of no root');
  const parsed = parsePartnerSet(partnerSet({ rootId: 3 }));
  assert.deepEqual(parsed.map(item => [item.rootId, item.trancheId, item.allocationId]), [[3, 0, 1], [3, 0, 2]]);
  assert.throws(() => parsePartnerSet(partnerSet({ rootId: 0 })), PublishedSetError, 'root ids start at 1');
  const duplicate = partnerSet({ rootId: 3 });
  duplicate.allocations.push({ ...duplicate.allocations[0] });
  assert.throws(() => parsePartnerSet(duplicate), /repeats 3\/0\/1/);
});

test('PS04 the frozen root selects its own set; without one, the most recently published set answers', async () => {
  const store = createMemoryPublishedStore();
  assert.equal(await store.hasEligibility(), false);
  await store.putEligibility(parseEligibilitySet(eligibilitySet(hash(1))));
  const later = eligibilitySet(hash(8));
  later.attestations = [later.attestations[1]];
  await store.putEligibility(parseEligibilitySet(later));
  assert.equal(await store.hasEligibility(), true);
  assert.equal((await store.eligibilityFor(A, hash(1)))?.maxSeats, 400, 'the frozen root still finds A');
  assert.equal(await store.eligibilityFor(A), null, 'A is not in the latest set');
  assert.equal((await store.eligibilityFor(B))?.root, hash(8));
  assert.equal(await store.eligibilityFor(A, hash(7)), null, 'an unknown root answers nothing');
});

test('PS05 a wallet sees only its own allocations, across roots, in claim order', async () => {
  const store = createMemoryPublishedStore();
  await store.putPartnerAllocations(parsePartnerSet(partnerSet({ rootId: 4 })));
  await store.putPartnerAllocations(parsePartnerSet(partnerSet({ rootId: 2 })));
  const mine = await store.partnerAllocationsFor(B.toUpperCase().replace('0X', '0x'));
  assert.deepEqual(mine.map(item => [item.rootId, item.allocationId]), [[2, 2], [4, 2]]);
  assert.ok(mine.every(item => item.beneficiary === B));
});

test('PS06 the file store reads the same shapes, reports a bad file as a published-set error and refuses writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'published-'));
  const eligibility = join(dir, 'eligibility.json');
  const distribution = join(dir, 'distribution.json');
  writeFileSync(eligibility, JSON.stringify(eligibilitySet()));
  writeFileSync(distribution, JSON.stringify(partnerSet({ rootId: 1 })));
  const store = createFilePublishedStore({ eligibility, distribution });
  assert.equal((await store.eligibilityFor(B))?.maxSeats, 10);
  assert.equal((await store.partnerAllocationsFor(A)).length, 1);
  await assert.rejects(() => store.putEligibility([]), /read-only/);
  writeFileSync(distribution, JSON.stringify(partnerSet()));
  await assert.rejects(() => store.partnerAllocationsFor(A), PublishedSetError);
});
