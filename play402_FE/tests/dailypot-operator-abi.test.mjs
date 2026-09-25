import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseAbi, toFunctionSignature } from 'viem';

// Every hand-written ABI fragment of the round operator, against the contract it calls as compiled. The operator
// once read `isFulfilled`, a function RoundRandomness never had: its tests used a fake chain, so nothing noticed until
// it ran against the real one.
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const source = readFileSync(fileURLToPath(new URL('../src/adapters/dailypot-operator/chain.ts', import.meta.url)), 'utf8');
const TARGET = { ROUNDS_WRITE: 'DailypotRounds', ROUNDS_READ: 'DailypotRounds', RANDOMNESS_READ: 'RoundRandomness', COLLECTOR_WRITE: 'RevenueCollector' };

function fragments(name) {
  const block = source.match(new RegExp(`const ${name} = parseAbi\\(\\[([\\s\\S]*?)\\]\\);`));
  assert.ok(block, `${name} is declared`);
  return parseAbi([...block[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
}

const shape = item => ({ inputs: item.inputs.map(i => (i.type === 'tuple' ? `(${i.components.map(c => c.type).join(',')})` : i.type)), outputs: item.outputs.map(o => (o.type === 'tuple' ? `(${o.components.map(c => `${c.type}`).join(',')})` : o.type)) });

test('OA01 every fragment the operator uses is a function the compiled contract has, with the same inputs and outputs', { skip: !existsSync(`${OUT}/RoundRandomness.sol/RoundRandomness.json`) && 'forge build output not available' }, () => {
  for (const [name, contract] of Object.entries(TARGET)) {
    const compiled = JSON.parse(readFileSync(`${OUT}/${contract}.sol/${contract}.json`, 'utf8')).abi.filter(item => item.type === 'function');
    for (const fragment of fragments(name)) {
      const match = compiled.find(item => toFunctionSignature(item) === toFunctionSignature(fragment));
      assert.ok(match, `${contract} has no ${toFunctionSignature(fragment)}`);
      assert.deepEqual(shape(fragment), shape(match), `${contract}.${fragment.name} returns what the operator decodes`);
    }
  }
});
