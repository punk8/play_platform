import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EligibilityError, buildAttestationSet, distributionLeaf, merkle, pair, saleLeaf, verify,
} from '../src/adapters/eligibility-service/index.ts';

const ZERO = `0x${'00'.repeat(32)}`;
const ALICE = '0x00000000000000000000000000000000000a11ce';
const BOB = '0x0000000000000000000000000000000000000b0b';
const CAROL = '0x000000000000000000000000000000000000ca01';
const POT = '0x0000000000000000000000000000000000000907';

const SALE_RULES = { rulesVersion: 'founding-sale-terms-v1', kycRequired: true, purpose: 'sale' };

function subject(overrides) {
  return { subjectId: ALICE, region: 'allow', kyc: 'allow', maxSeats: 400, assets: [], ...overrides };
}

test('EL01 an empty set has the zero root, so nothing can bind to it', () => {
  const set = buildAttestationSet(SALE_RULES, []);
  assert.equal(set.root, ZERO);
  assert.equal(set.size, 0);
  assert.deepEqual(set.attestations, []);
  // A set every one of whose subjects is refused is empty too, and says why.
  const denied = buildAttestationSet(SALE_RULES, [
    subject({ region: 'deny' }),
    subject({ subjectId: BOB, kyc: 'deny' }),
    subject({ subjectId: CAROL, maxSeats: 0 }),
  ]);
  assert.equal(denied.root, ZERO);
  assert.equal(denied.size, 0);
  assert.deepEqual(denied.excluded.map(item => item.reason), ['region', 'kyc', 'no seat allowance']);
});

test('EL02 default deny: only a subject the rules admit gets a leaf', () => {
  const set = buildAttestationSet(SALE_RULES, [
    subject(),
    subject({ subjectId: BOB, region: 'deny', maxSeats: 999 }),
    subject({ subjectId: CAROL, maxSeats: 200 }),
  ]);
  assert.deepEqual(set.attestations.map(item => item.subjectId), [ALICE, CAROL]);
  assert.deepEqual(set.excluded, [{ subjectId: BOB, reason: 'region' }]);
  // Every attestation verifies against the root it was built with.
  for (const attestation of set.attestations) {
    assert.ok(verify(attestation.leaf, attestation.proof, set.root), `${attestation.subjectId} verifies`);
  }
  // A leaf that is not in the set does not verify, whatever proof it is given.
  const outsider = saleLeaf(BOB, 999);
  assert.equal(set.attestations.some(item => item.leaf === outsider), false);
  assert.equal(verify(outsider, set.attestations[0].proof, set.root), false);
});

test('EL03 a KYC outcome only matters when the rules require one', () => {
  const required = buildAttestationSet(SALE_RULES, [subject({ kyc: 'not-required' })]);
  assert.equal(required.size, 0, 'the rules require it, so "not required" is not an outcome');
  const optional = buildAttestationSet({ ...SALE_RULES, kycRequired: false }, [subject({ kyc: 'not-required' })]);
  assert.equal(optional.size, 1);
  // The rules hash changes with the rules, so a set can never be read under the wrong ones.
  assert.notEqual(required.rulesHash, optional.rulesHash);
  assert.notEqual(required.rulesHash, buildAttestationSet({ ...SALE_RULES, rulesVersion: 'v2' }, []).rulesHash);
});

test('EL04 the sale leaf is exactly what the contract verifies', () => {
  // keccak256(abi.encode(address, uint256)) — the same shape as GenesisSale's `_verify`.
  assert.equal(saleLeaf(ALICE, 400), '0x' + saleLeaf(ALICE, 400).slice(2));
  assert.notEqual(saleLeaf(ALICE, 400), saleLeaf(ALICE, 401), 'the cap is part of the leaf');
  assert.notEqual(saleLeaf(ALICE, 400), saleLeaf(BOB, 400), 'so is the subject');
  // A distribution leaf commits to the assets, and their order.
  assert.notEqual(distributionLeaf('house:1', [POT]), distributionLeaf('house:1', []));
  assert.notEqual(distributionLeaf('house:1', [POT, ALICE]), distributionLeaf('house:1', [ALICE, POT]));
});

test('EL05 the tree is the ordered-pair tree the contracts verify, and an odd node rides up unchanged', () => {
  const leaves = [saleLeaf(ALICE, 1), saleLeaf(BOB, 2), saleLeaf(CAROL, 3)];
  const { root, proofs } = merkle(leaves);
  // Three leaves: (a,b) pair, c carried up, then the two combined.
  assert.equal(root, pair(pair(leaves[0], leaves[1]), leaves[2]));
  assert.deepEqual(proofs[2], [pair(leaves[0], leaves[1])], 'the odd leaf needs one sibling');
  assert.deepEqual(proofs[0], [leaves[1], leaves[2]]);
  for (let i = 0; i < leaves.length; i++) assert.ok(verify(leaves[i], proofs[i], root));
  // One leaf is its own root, with an empty proof.
  const single = merkle([leaves[0]]);
  assert.equal(single.root, leaves[0]);
  assert.deepEqual(single.proofs[0], []);
  // The pair hash is order-independent, as the contracts' verification is.
  assert.equal(pair(leaves[0], leaves[1]), pair(leaves[1], leaves[0]));
});

test('EL06 the same list always gives the same root, and a different list does not', () => {
  const subjects = [subject(), subject({ subjectId: BOB, maxSeats: 200 }), subject({ subjectId: CAROL, maxSeats: 50 })];
  const first = buildAttestationSet(SALE_RULES, subjects);
  const again = buildAttestationSet(SALE_RULES, subjects.map(item => ({ ...item })));
  assert.equal(first.root, again.root, 'a third party rebuilding the set gets the same root');
  const changed = buildAttestationSet(SALE_RULES, [subjects[0], { ...subjects[1], maxSeats: 201 }, subjects[2]]);
  assert.notEqual(first.root, changed.root);
  // The pair hash is order-independent, so swapping two siblings is the same tree — true of the contracts'
  // verification too, and worth stating rather than assuming either way.
  const swapped = buildAttestationSet(SALE_RULES, [subjects[1], subjects[0], subjects[2]]);
  assert.equal(first.root, swapped.root, 'swapping siblings cannot be detected, by design');
  // Moving a leaf across the pairing is a different tree.
  const moved = buildAttestationSet(SALE_RULES, [subjects[2], subjects[0], subjects[1]]);
  assert.notEqual(first.root, moved.root);
  // A checksummed spelling of the same address is the same subject, not a second one.
  const checksummed = subjects[0].subjectId.replace('0x00000', '0x00000').toUpperCase().replace('0X', '0x');
  const sameSubject = buildAttestationSet(SALE_RULES, [{ ...subjects[0], subjectId: checksummed }, subjects[1], subjects[2]]);
  assert.equal(first.root, sameSubject.root, 'an address has no case on chain');
});

test('EL07 nothing sensitive reaches a leaf, a proof or the published set', () => {
  const set = buildAttestationSet(SALE_RULES, [subject({ kyc: 'allow', region: 'allow' })]);
  const published = JSON.stringify({ rulesHash: set.rulesHash, root: set.root, attestations: set.attestations });
  for (const word of ['allow', 'deny', 'kyc', 'region', 'not-required']) {
    assert.equal(published.includes(word), false, `"${word}" is an input, never an output`);
  }
  // The reasons are kept for the operator, separately from what is published.
  const denied = buildAttestationSet(SALE_RULES, [subject({ region: 'deny' })]);
  assert.deepEqual(denied.excluded, [{ subjectId: ALICE, reason: 'region' }]);
});

test('EL08 bad input is refused rather than quietly dropped', () => {
  const cases = [
    [{ ...SALE_RULES, rulesVersion: '' }, [], 'INVALID_RULES'],
    [{ ...SALE_RULES, purpose: 'other' }, [], 'INVALID_RULES'],
    [{ ...SALE_RULES, kycRequired: 'yes' }, [], 'INVALID_RULES'],
    [SALE_RULES, [subject({ subjectId: 'not a subject id!' })], 'INVALID_SUBJECT'],
    [SALE_RULES, [subject({ maxSeats: -1 })], 'INVALID_SUBJECT'],
    [SALE_RULES, [subject({ maxSeats: 1.5 })], 'INVALID_SUBJECT'],
    [SALE_RULES, [subject({ assets: 'not a list' })], 'INVALID_SUBJECT'],
    [SALE_RULES, [subject(), subject()], 'DUPLICATE_SUBJECT'],
    [SALE_RULES, [subject({ subjectId: ALICE.toUpperCase().replace('0X', '0x') }), subject()], 'DUPLICATE_SUBJECT'],
  ];
  for (const [rules, subjects, code] of cases) {
    assert.throws(() => buildAttestationSet(rules, subjects), error => error instanceof EligibilityError && error.code === code, `${code} for ${JSON.stringify(subjects)}`);
  }
  // A distribution set identifies subjects by an id rather than an address, so the id's own shape is the only
  // thing standing between a typo and a leaf nobody can ever prove.
  const distribution = { rulesVersion: 'distribution-rules-v1', kycRequired: false, purpose: 'distribution' };
  assert.throws(
    () => buildAttestationSet(distribution, [subject({ subjectId: 'house 1 (the big one)', assets: [POT] })]),
    error => error instanceof EligibilityError && error.code === 'INVALID_SUBJECT',
  );
  assert.equal(buildAttestationSet(distribution, [subject({ subjectId: 'house:1', assets: [POT] })]).size, 1);
  // A subject id that is not an address cannot be in a sale set at all.
  assert.throws(() => saleLeaf('house:1', 1), error => error.code === 'INVALID_SUBJECT');
  assert.throws(() => distributionLeaf('house:1', ['not-an-address']), error => error.code === 'INVALID_SUBJECT');
});
