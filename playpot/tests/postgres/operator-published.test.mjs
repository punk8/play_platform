import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createPgPublishedStore } from '../../src/lib/platform/published.ts';
import { createPgStore } from '../../src/lib/platform/pg-store.ts';
import { publishToPostgres } from '../../../play402_FE/src/adapters/platform-operator/partner-chain.ts';
import { publishLeavesToPostgres } from '../../../play402_FE/src/adapters/platform-operator/chain.ts';

/**
 * What the operator writes, read by the site: the operator's two Postgres publishers (play402_FE) against the site's
 * own stores (this app), on one real database. The two are separate programs that agree only through these tables,
 * so this is the test that the agreement holds. Skipped, with a reason, when `DATABASE_URL` is not set.
 */
const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL is not set, so there is no database to test against';
const CHAIN = 4663;
const a = n => `0x${n.toString(16).padStart(40, '0')}`;
const h = n => `0x${n.toString(16).padStart(64, '0')}`;

before(async () => {
  if (!url) return;
  const { db } = await import('../../src/lib/db.ts');
  await db().execute('delete from public.partner_allocations');
  await db().execute('delete from public.pol_leaves');
});
after(async () => { await globalThis.__playpotPool?.end(); });

test('OW01 a partner claim the operator publishes is the claim the site serves, field for field', { skip }, async () => {
  const rows = [
    { rootId: 3, allocationId: 0, trancheId: 0, beneficiary: a(0xa1).toUpperCase().replace('0X', '0x'), houseId: 1, asset: a(0x51), amount: '3333346576', proof: [h(1), h(2)] },
    { rootId: 3, allocationId: 1, trancheId: 0, beneficiary: a(0xa2), houseId: 2, asset: a(0x51), amount: '1666653423', proof: [h(3)] },
  ];
  await publishToPostgres(url, CHAIN, rows);
  const site = createPgPublishedStore(CHAIN);
  assert.equal(await site.hasPartnerAllocations(), true);
  const mine = await site.partnerAllocationsFor(a(0xa1));
  assert.deepEqual(mine, [{ rootId: 3, allocationId: 0, beneficiary: a(0xa1), houseId: 1, asset: a(0x51), amount: '3333346576', trancheId: 0, proof: [h(1), h(2)] }], 'the address is stored lowercased and found either way');
  // Publishing again replaces rather than duplicates: a corrected set overwrites the row it corrects.
  await publishToPostgres(url, CHAIN, [{ ...rows[1], amount: '1666653424' }]);
  const theirs = await site.partnerAllocationsFor(a(0xa2));
  assert.equal(theirs.length, 1);
  assert.equal(theirs[0].amount, '1666653424');
  // Another chain's rows are another chain's.
  assert.deepEqual(await createPgPublishedStore(1).partnerAllocationsFor(a(0xa1)), []);
});

test('OW02 a reward leaf the operator publishes is the leaf the site’s ledger lists, one per tranche', { skip }, async () => {
  const leaf = (trancheId, rawAmountAtoms) => ({ rootId: 1, allocationId: 4, beneficiary: a(0xb1), houseId: 0, asset: a(0x907), rawAmountAtoms, trancheId, proof: [h(9 + trancheId)], protocolId: 1, bucket: 0 });
  // A pol-engine-v2 allocation of 10.5 POT split 50/25/25: three leaves under allocation 4.
  await publishLeavesToPostgres(url, CHAIN, [leaf(0, '5250000000000000000'), leaf(1, '2625000000000000000'), leaf(2, '2625000000000000000')]);
  const leaves = await createPgStore(CHAIN).listLeaves();
  assert.deepEqual(leaves, [leaf(0, '5250000000000000000'), leaf(1, '2625000000000000000'), leaf(2, '2625000000000000000')]);
  // Republishing one tranche replaces that tranche only.
  await publishLeavesToPostgres(url, CHAIN, [leaf(2, '2625000000000000001')]);
  assert.deepEqual((await createPgStore(CHAIN).listLeaves()).map(l => l.rawAmountAtoms), ['5250000000000000000', '2625000000000000000', '2625000000000000001']);
});
