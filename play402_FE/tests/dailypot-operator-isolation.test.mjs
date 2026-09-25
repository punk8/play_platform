import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runOperatorStep } from '../src/adapters/dailypot-operator/runner.ts';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
/** The code with its prose removed, for guards that are about what a file *does*, not what it says. */
const code = (path) => source(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('OPI01 the runner holds no key and knows no chain client', () => {
  const runner = code('src/adapters/dailypot-operator/runner.ts');
  for (const forbidden of ['viem', 'privateKey', 'PRIVATE_KEY', 'process.env', 'createWalletClient', 'http(']) {
    assert.equal(runner.includes(forbidden), false, `the runner must not mention ${forbidden}`);
  }
  const decision = code('src/adapters/dailypot-operator/index.ts');
  for (const forbidden of ['viem', 'fetch(', 'process.env', 'Date.now']) {
    assert.equal(decision.includes(forbidden), false, `the decision must not mention ${forbidden}`);
  }
});

test('OPI02 the chain side can sign exactly four functions, and none of them is a claim', () => {
  const chain = source('src/adapters/dailypot-operator/chain.ts');
  const writes = [...chain.matchAll(/functionName: '([a-zA-Z]+)'/g)].map(m => m[1]);
  const signed = [...chain.matchAll(/wallet\.writeContract\(\{[^}]*functionName: '([a-zA-Z]+)'/g)].map(m => m[1]);
  assert.deepEqual([...new Set(signed)].sort(), ['freeze', 'payShare', 'settle', 'sweep']);
  // Everything else it touches is a read.
  for (const name of writes) {
    assert.ok(
      ['freeze', 'payShare', 'settle', 'sweep', 'currentRoundId', 'roundEnd', 'roundKey', 'getRound', 'payableShares', 'outcomes', 'balanceOf'].includes(name),
      `${name} is neither one of the four writes nor a known read`,
    );
  }
  const chainCode = code('src/adapters/dailypot-operator/chain.ts');
  for (const forbidden of ['claimJackpot', 'grantRole', 'rescue', 'setQualified', 'approve', 'transfer', 'buy(']) {
    assert.equal(chainCode.includes(forbidden), false, `the chain side must not call ${forbidden}`);
  }
});

test('OPI03 a step does one thing and reports what it did', async () => {
  const sent = [];
  const chain = {
    read: async () => ({
      chainTime: 1_800_000_000,
      rounds: [{ roundId: 1, status: 'open', endsAt: 1_799_999_999, beaconFulfilled: false }],
      payable: { community: '0', channel: '0', protocol: '0' },
      sweepable: '0',
      protocolId: 1,
      asset: '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0',
    }),
    send: async (action) => { sent.push(action); return { hash: '0xabc' }; },
  };
  const lines = [];
  const result = await runOperatorStep(chain, line => lines.push(line));
  assert.equal(sent.length, 1, 'one thing');
  assert.equal(result.action.kind, 'freeze');
  assert.equal(result.hash, '0xabc');
  assert.match(lines[0], /^freeze round 1 - .* - 0xabc$/);
});

test('OPI04 with nothing to do it sends nothing at all', async () => {
  let sends = 0;
  const chain = {
    read: async () => ({
      chainTime: 1_800_000_000, rounds: [],
      payable: { community: '0', channel: '0', protocol: '0' },
      sweepable: '0', protocolId: 1, asset: '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0',
    }),
    send: async () => { sends += 1; return { hash: '0x0' }; },
  };
  const result = await runOperatorStep(chain);
  assert.equal(sends, 0, 'nothing was sent, so there is nothing to point at');
  assert.equal(result.action.kind, 'none');
  assert.equal(result.hash, undefined);
});

test('OPI05 the read is taken fresh on every step, never cached', async () => {
  let reads = 0;
  const chain = {
    read: async () => {
      reads += 1;
      return {
        chainTime: 1_800_000_000, rounds: [],
        payable: { community: '0', channel: '0', protocol: '0' },
        sweepable: '0', protocolId: 1, asset: '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0',
      };
    },
    send: async () => ({ hash: '0x0' }),
  };
  await runOperatorStep(chain);
  await runOperatorStep(chain);
  assert.equal(reads, 2, 'two steps, two reads');
  // Against the code, not the comments: a guard that reads prose fails the moment prose explains the guard.
  const runner = code('src/adapters/dailypot-operator/runner.ts');
  assert.match(runner, /await chain\.read\(\)/);
  assert.equal(/cache|memo|last(Read|State)/i.test(runner), false, 'nothing is remembered between steps');
});

test('OPI06 the entry point refuses to guess a deployment, and writes no key', () => {
  const cli = source('verification/run-operator-step.ts');
  assert.match(cli, /refuses to guess a deployment/);
  for (const name of ['OPERATOR_ROUNDS', 'OPERATOR_RANDOMNESS', 'OPERATOR_COLLECTOR', 'OPERATOR_RECEIVER', 'OPERATOR_ASSET', 'OPERATOR_KEY']) {
    assert.ok(cli.includes(name), `${name} comes from the environment`);
  }
  assert.equal(/0x[0-9a-fA-F]{64}/.test(cli), false, 'no key is written into the entry point');
});
