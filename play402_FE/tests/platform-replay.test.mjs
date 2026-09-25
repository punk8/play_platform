import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abisFor, buildReplayFixture } from './platform-rehearsal/replay-fixture.ts';
import { renderReplayReport, replayPlatformState } from './platform-rehearsal/replay.ts';

const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const available = existsSync(anvil) && existsSync(path.resolve('..', 'x402', 'out', 'GrowthBudgetGovernor.sol', 'GrowthBudgetGovernor.json'));
const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

async function withChain(run) {
  const port = 34_000 + Math.floor(Math.random() * 1_000);
  const child = spawn(anvil, ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let attempt = 0; attempt < 60 && !up; attempt++) {
      try {
        const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
        up = response.ok;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    assert.ok(up, 'anvil started');
    return await run(rpcUrl);
  } finally {
    child.kill();
  }
}

test('RP01 the tool is read-only: it holds no key and sends nothing', () => {
  const replay = source('tests/platform-rehearsal/replay.ts');
  for (const forbidden of ['writeContract', 'privateKeyToAccount', 'sendTransaction', 'createWalletClient', 'mnemonicToAccount']) {
    assert.equal(replay.includes(forbidden), false, `${forbidden} has no place in a recovery tool`);
  }
  assert.match(replay, /read-only/i);
  // And it reads the head without viem's cache, the way card 17 learned to.
  assert.match(replay, /getBlockNumber\(\{ cacheTime: 0 \}\)/);
});

test('RP02 a disagreement is reported as a fact to explain, not as a verdict', () => {
  const report = renderReplayReport({
    chainId: 31337, fromBlock: 1, toBlock: 2,
    counts: { position: 1, allocation: 0, distribution: 0, budget: 0 },
    records: [], disagreements: [{ kind: 'position', id: '7', fromEvents: {}, fromChain: {}, agrees: false, differences: ['seats: events say 400, the chain says 300'] }],
    status: 'disagrees',
  });
  assert.match(report, /Status: \*\*disagrees\*\*/);
  assert.match(report, /### position 7/);
  assert.match(report, /seats: events say 400, the chain says 300/);
  assert.match(report, /not proof of a bug on either side/);
});

test('RP03 every identifier is rebuilt from events and agrees with the chain', { skip: !available && 'anvil or the forge build output is not available', timeout: 180_000 }, async () => {
  await withChain(async rpcUrl => {
    const fixture = await buildReplayFixture({ rpcUrl });
    const abis = abisFor();
    const report = await replayPlatformState({
      rpcUrl, chainId: fixture.chainId, abis, fromBlock: fixture.fromBlock,
      addresses: {
        seats: fixture.addresses.seats, sale: fixture.addresses.sale,
        distributions: fixture.addresses.distributions, distributor: fixture.addresses.distributor,
        growth: fixture.addresses.growth,
      },
    });
    // Every kind the card names is actually exercised; a green run over nothing would prove nothing.
    assert.ok(report.counts.position > 0, 'positionId rebuilt');
    assert.ok(report.counts.allocation > 0, 'allocationId rebuilt');
    assert.ok(report.counts.distribution > 0, 'distribution roots rebuilt');
    assert.ok(report.counts.budget > 0, 'budgetId rebuilt');
    assert.equal(report.status, 'agrees', JSON.stringify(report.disagreements, null, 2));
    assert.equal(report.disagreements.length, 0);
  });
});

test('RP04 a range that misses what happened is caught, not glossed over', { skip: !available && 'anvil or the forge build output is not available', timeout: 180_000 }, async () => {
  await withChain(async rpcUrl => {
    const fixture = await buildReplayFixture({ rpcUrl });
    const abis = abisFor();
    // Starting after the withdrawal, the events say the position still holds every seat while the chain knows
    // better. This is the check that the tool really compares rather than agreeing by construction.
    const report = await replayPlatformState({
      rpcUrl, chainId: fixture.chainId, abis, fromBlock: fixture.fromBlock,
      toBlock: fixture.withdrawalBlock - 1,
      addresses: { seats: fixture.addresses.seats },
    });
    assert.equal(report.status, 'disagrees', 'a truncated range must not read as agreement');
    const position = report.disagreements.find(record => record.kind === 'position');
    assert.ok(position, 'the position is the record that disagrees');
    assert.ok(position.differences.some(line => line.startsWith('unwithdrawnSeats:')), position.differences.join('; '));
  });
});
