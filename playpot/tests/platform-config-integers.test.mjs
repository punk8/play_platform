import test from 'node:test';
import assert from 'node:assert/strict';
import { integerEnv, platformConfig } from '../src/lib/platform/config.ts';

// An unset setting is its documented default. `Number('')` is 0, so before this an unset PLATFORM_CONFIRMATIONS
// indexed to the chain's head and an unset PLATFORM_MAX_BLOCKS stepped one block at a time.
const A = n => `0x${n.toString(16).padStart(40, '0')}`;
const STAGE1 = {
  NEXT_PUBLIC_PLATFORM_CHAIN_ID: '4663', NEXT_PUBLIC_PLATFORM_EPOCH_T0: '1790000000',
  NEXT_PUBLIC_PLATFORM_REGISTRY: A(1), NEXT_PUBLIC_PLATFORM_COLLECTOR: A(2), NEXT_PUBLIC_PLATFORM_VAULT: A(3),
  NEXT_PUBLIC_PLATFORM_CONTROLLER: A(4), NEXT_PUBLIC_PLATFORM_RESERVE: A(5), NEXT_PUBLIC_PLATFORM_MANAGER: A(6),
  NEXT_PUBLIC_PLATFORM_DISTRIBUTOR: A(7), NEXT_PUBLIC_PLATFORM_POT: A(8), NEXT_PUBLIC_PLATFORM_UNIT: A(9),
};

function withEnv(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('CI01 an unset or blank setting takes its documented default, not zero', () => {
  withEnv({ PLAYPOT_TEST_INTEGER: undefined }, () => assert.equal(integerEnv('PLAYPOT_TEST_INTEGER', 7), 7));
  withEnv({ PLAYPOT_TEST_INTEGER: '  ' }, () => assert.equal(integerEnv('PLAYPOT_TEST_INTEGER', 7), 7));
  withEnv({ PLAYPOT_TEST_INTEGER: '0' }, () => assert.equal(integerEnv('PLAYPOT_TEST_INTEGER', 7), 0, 'an explicit zero is a zero'));
  const config = withEnv({ ...STAGE1, PLATFORM_CONFIRMATIONS: undefined, PLATFORM_MAX_BLOCKS: undefined, PLATFORM_START_BLOCK: undefined }, () => platformConfig());
  assert.ok(config, 'the stage-1 ledger is configured');
  assert.equal(config.confirmations, 20);
  assert.equal(config.maxBlocks, 2000);
  assert.equal(config.startBlock, 0);
});

test('CI02 a malformed indexer setting is refused by name, never replaced by a default', () => {
  const set = { ...STAGE1, PLATFORM_CONFIRMATIONS: '5000', PLATFORM_MAX_BLOCKS: '5000', PLATFORM_START_BLOCK: '70600000' };
  const config = withEnv(set, () => platformConfig());
  assert.deepEqual([config.confirmations, config.maxBlocks, config.startBlock], [5000, 5000, 70600000]);
  assert.throws(() => withEnv({ ...set, PLATFORM_CONFIRMATIONS: '5,000' }, () => platformConfig()), /PLATFORM_CONFIRMATIONS must be a whole number, not "5,000"/);
  assert.throws(() => withEnv({ ...set, PLATFORM_MAX_BLOCKS: '-1' }, () => platformConfig()), /PLATFORM_MAX_BLOCKS must be a whole number/);
  assert.throws(() => withEnv({ ...set, PLATFORM_START_BLOCK: '70600000.5' }, () => platformConfig()), /PLATFORM_START_BLOCK must be a whole number/);
});
