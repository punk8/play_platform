import test from 'node:test';
import assert from 'node:assert/strict';
import { isLagging, withLagRetry } from '../src/lib/platform/chain.ts';

// Found on the public testnet on 2026-09-23: a page reads at one pinned block, and a load-balanced RPC can route the
// read to a node that has not reached it. That node answers with an error, not with stale data; the read is asked again.
test('CL01 a read a lagging node refused is asked again; a contract revert is an answer and is not', async () => {
  let refusals = 2;
  let calls = 0;
  const client = withLagRetry({
    readContract: async args => { calls += 1; if (refusals > 0) { refusals -= 1; throw new Error('Missing or invalid parameters.'); } return `value at ${args.blockNumber}`; },
    getBlock: async () => ({ number: 7n }),
    chain: { id: 46630 },
  }, 5, 1);
  assert.equal(await client.readContract({ blockNumber: 7n }), 'value at 7');
  assert.equal(calls, 3, 'two refusals, then the answer');
  assert.deepEqual(await client.getBlock(), { number: 7n });
  assert.deepEqual(client.chain, { id: 46630 }, 'everything else is the client itself');

  let reverts = 0;
  const reverting = withLagRetry({ readContract: async () => { reverts += 1; throw new Error('The contract function "rootOf" reverted.'); } }, 5, 1);
  await assert.rejects(reverting.readContract({}), /reverted/);
  assert.equal(reverts, 1, 'a revert is not retried');

  const stuck = withLagRetry({ readContract: async () => { throw new Error('header not found'); } }, 3, 1);
  await assert.rejects(stuck.readContract({}), /header not found/, 'a node that never catches up still fails, after the attempts');
  assert.equal(isLagging(new Error('unknown block')), true);
  assert.equal(isLagging(new Error('execution reverted')), false);
});
