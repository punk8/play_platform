import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REHEARSAL_PARAMETERS, renderRehearsalReport, runPlatformRehearsal } from './platform-rehearsal/runner.ts';

// K1-8 on a local Anvil node (Foundry). Skipped where Anvil is not installed; never touches a public network.
const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const artifacts = path.resolve('..', 'x402', 'out', 'POTToken.sol', 'POTToken.json');
const available = existsSync(anvil) && existsSync(artifacts);

async function startAnvil() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(anvil, ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (response.ok) return { child, rpcUrl };
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  child.kill();
  throw new Error('anvil did not start');
}

test('RH01 three epochs from ticket to claim on a local Anvil node, indexed into the public ledger and replayed in Python', { skip: !available && 'anvil or the forge build output is not available' }, async () => {
  const { child, rpcUrl } = await startAnvil();
  try {
    const summary = await runPlatformRehearsal({ rpcUrl });
    assert.equal(summary.status, 'passed', summary.failures.join('\n'));
    assert.equal(summary.mode, 'local-anvil');
    assert.equal(summary.epochs.length, 3);
    // Epoch 1: 180 U of tickets -> 27 U contribution -> E_app 1350 POT bound by the market term -> 20% cap -> 270 POT, and the retained
    // 1,080 POT come back as the launch fill (below the frozen 20,000 POT LaunchApp quota per epoch).
    const [first, second, third] = summary.epochs;
    assert.equal(first.contributionAtoms, '27000000');
    assert.equal(first.engine.eAppAtoms, (1350n * 10n ** 18n).toString());
    assert.equal(first.engine.bindingTerm, 'market');
    // The launch fill of 1,080 POT splits 756/324; 756 POT weighted 100/50/30 divides exactly (420 / 210 / 126), so no dust.
    assert.deepEqual(first.proposals.map(p => [p.rootId, p.bucket]), [[1, 0], [2, 3]]);
    assert.equal(first.proposals[0].total, (270n * 10n ** 18n).toString());
    assert.equal(first.engine.roots[1].dustAtoms, '0');
    assert.equal(BigInt(first.proposals[1].total) + BigInt(first.engine.roots[1].dustAtoms), 1080n * 10n ** 18n);
    assert.deepEqual([...first.engine.roots[1].leaves.map(l => l.rawAmountAtoms)].sort(), [(420n * 10n ** 18n).toString(), (210n * 10n ** 18n).toString(), (126n * 10n ** 18n).toString(), (324n * 10n ** 18n).toString()].sort());
    // App root: users 189 POT weighted 100/50/30 (alice 105, bob 52.5, carol 31.5) and the operator's 81 POT.
    assert.deepEqual([...first.engine.roots[0].leaves.map(l => l.rawAmountAtoms)].sort(), [(105n * 10n ** 18n).toString(), (52500n * 10n ** 15n).toString(), (31500n * 10n ** 15n).toString(), (81n * 10n ** 18n).toString()].sort());
    assert.equal(first.engine.roots[0].leaves.reduce((sum, l) => sum + BigInt(l.rawAmountAtoms), 0n), 270n * 10n ** 18n);
    assert.equal(first.claims.length, 8);
    // Epoch 2: 300 U -> 45 U; history mean 27 U; the launch fill is still open.
    assert.equal(second.contributionAtoms, '45000000');
    assert.equal(second.engine.weights[0].historyMeanAtoms, '27000000');
    assert.equal(second.proposals.length, 2);
    // Epoch 3: still inside the launch deadline (epoch 6) -> two roots again; history covers epochs 1 and 2.
    assert.equal(third.contributionAtoms, '27000000');
    assert.equal(third.proposals.length, 2);
    assert.equal(third.engine.launchUnusedAtoms, (18920n * 10n ** 18n).toString(), 'the unused part of the 20,000 POT quota stays in the reserve');
    assert.deepEqual(third.snapshot.protocols[0].history.map(h => h.epochId), [1, 2]);
    for (const epoch of summary.epochs) {
      assert.equal(epoch.replay.checked, true, 'python3 replays every epoch');
      assert.equal(epoch.replay.matches, true, `epoch ${epoch.epochId}: Python roots equal the engine roots`);
      assert.ok(epoch.proposals.every(p => p.confirmTx !== '0x'));
    }
    assert.deepEqual(summary.ledgerChecks.filter(c => !c.ok), []);
    assert.equal(summary.ledger.roots.length, 6);
    assert.equal(summary.ledger.roots.every(r => r.status === 'confirmed'), true);
    assert.equal(summary.views.overview, 'ready');
    const report = renderRehearsalReport(summary);
    assert.match(report, /^# K1-8 local rehearsal/);
    assert.doesNotMatch(report, /\p{Script=Han}/u);
    assert.equal(REHEARSAL_PARAMETERS.launchDeadlineEpoch, 6);
    assert.equal(REHEARSAL_PARAMETERS.genesisSupply, 8_000_000n * 10n ** 18n, 'the decided plan A genesis');
    assert.equal(summary.ledger.treasury.supply.maxSupplyEffectiveAtoms, (10_000_000n * 10n ** 18n).toString());
    assert.deepEqual(summary.ledger.treasury.buckets.map(b => b.budgetAtoms), [1_500_000n, 500_000n, 300_000n, 200_000n].map(v => (v * 10n ** 18n).toString()));
  } finally {
    child.kill();
  }
});

test('RH02 the runner refuses anything but a loopback RPC', async () => {
  await assert.rejects(() => runPlatformRehearsal({ rpcUrl: 'https://rpc.testnet.chain.robinhood.com' }), /loopback/);
  await assert.rejects(() => runPlatformRehearsal({ rpcUrl: 'http://10.0.0.5:8545' }), /loopback/);
});
