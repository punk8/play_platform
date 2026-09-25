import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, getContractAddress, keccak256, stringToHex } from 'viem';
import { VAULT_AT_TGE, deploymentManifest, planGenesisDeployment, renderDryRun, runGenesisDeploymentDryRun, serializePlan } from './platform-rehearsal/deployment.ts';

const table = JSON.parse(readFileSync(fileURLToPath(new URL('../verification/pot-genesis-table.draft.json', import.meta.url)), 'utf8'));
const POT = 10n ** 18n;
const inputs = {
  table, deployer: '0x000000000000000000000000000000000000d3b1', startNonce: 5,
  timelock: '0x0000000000000000000000000000000000000a01', guardian: '0x0000000000000000000000000000000000000a02', publisher: '0x0000000000000000000000000000000000000a03', confirmer: '0x0000000000000000000000000000000000000a04',
  teamBeneficiary: '0x0000000000000000000000000000000000000a05', ecosystemBeneficiary: '0x0000000000000000000000000000000000000a06',
  t0: 1_800_000_000, epochLength: 30 * 86400, seasonEpochs: 3, challengePeriodSeconds: 48 * 3600, monthlyCapBps: 200, unitAsset: null,
};
const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const available = existsSync(anvil) && existsSync(path.resolve('..', 'x402', 'out', 'GenesisLineEscrow.sol', 'GenesisLineEscrow.json'));

test('DP01 the plan is pure and deterministic: nonces, predicted addresses, table hash and constructor arguments', () => {
  const plan = planGenesisDeployment(inputs);
  assert.deepEqual(serializePlan(plan), serializePlan(planGenesisDeployment(inputs)));
  assert.equal(plan.steps.length, 13);
  assert.deepEqual(plan.steps.map(step => step.nonce), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(plan.steps.map(step => step.artifact), ['EpochManager', 'TreasuryVault', 'RevenueReceiver', 'ProtocolRegistry', 'RevenueCollector', 'GenesisLineEscrow', 'GenesisLineEscrow', 'GenesisVestingWallet', 'GenesisVestingWallet', 'POTToken', 'CapitalAllocationController', 'RewardReserve', 'RewardRootManager']);
  for (const step of plan.steps) assert.equal(step.address, getContractAddress({ from: inputs.deployer, nonce: BigInt(step.nonce) }).toLowerCase());
  assert.equal(plan.addresses.allocator, getContractAddress({ from: plan.addresses.pot, nonce: 1n }).toLowerCase());
  // The table names the escrows, the vesting wallets, the reserve and the vault in table order.
  assert.deepEqual(plan.lines.map(line => [line.id, line.contract, line.to]), [
    ['sale-principal', 'GenesisLineEscrow', plan.addresses.saleEscrow], ['initial-pol', 'GenesisLineEscrow', plan.addresses.polEscrow], ['reward-reserve', 'RewardReserve', plan.addresses.reserve],
    ['team', 'GenesisVestingWallet', plan.addresses.teamVesting], ['ecosystem', 'GenesisVestingWallet', plan.addresses.ecosystemVesting], ['protocol-inventory', 'TreasuryVault', plan.addresses.vault],
  ]);
  assert.equal(plan.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n), 8_000_000n * POT);
  const expectedHash = keccak256(encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] }], [plan.lines.map(line => ({ to: line.to, amount: BigInt(line.amount) }))]));
  assert.equal(plan.tableHash, expectedHash);
  assert.deepEqual(plan.potConstructorArgs.slice(0, 5), ['Playpot', 'POT', 8_000_000n * POT, 10_000_000n * POT, inputs.timelock]);
  assert.equal(plan.potConstructorArgs[6], plan.tableHash);
  const team = plan.steps[7];
  assert.deepEqual(team.args, [stringToHex('team', { size: 32 }), inputs.teamBeneficiary, BigInt(inputs.t0 + 6 * 30 * 86400), BigInt(24 * 30 * 86400)]);
  const ecosystem = plan.steps[8];
  assert.equal(ecosystem.args[2], BigInt(inputs.t0 + 3 * 30 * 86400));
  assert.equal(plan.postDeploy[0].functionName, 'distribute');
  assert.equal(plan.postDeploy.filter(call => call.functionName === 'setBucketBudget').length, 4);
  assert.deepEqual(plan.postDeploy.find(call => call.functionName === 'setInventoryTotal').args, [2_500_000n * POT]);
  assert.ok(plan.pendingInputs.some(item => item.includes('U asset')), 'the U asset is pending when not given');
  assert.ok(!planGenesisDeployment({ ...inputs, unitAsset: '0x0000000000000000000000000000000000000c0d' }).pendingInputs.some(item => item.includes('U asset')));
  assert.throws(() => planGenesisDeployment({ ...inputs, timelock: 'not-an-address' }), /timelock/);
  assert.throws(() => planGenesisDeployment({ ...inputs, table: { ...table, genesisSupply: '7000000' } }), /checks/);
  const manifest = deploymentManifest(table, { epochLength: 30 * 86400, seasonEpochs: 3, challengePeriodSeconds: 48 * 3600, monthlyCapBps: 200 });
  assert.equal(manifest.token.genesisSupplyAtoms, (8_000_000n * POT).toString());
  assert.equal(manifest.lines[0].atTge.contract, 'GenesisLineEscrow');
  assert.equal(manifest.deploymentOrder.length, 13);
  assert.ok(manifest.pendingInputs.length >= 8);
  assert.equal(Object.keys(VAULT_AT_TGE).length, 6);
  assert.doesNotMatch(JSON.stringify(manifest), /\p{Script=Han}/u);
});

test('DP02 the dry run deploys the plan on Anvil and every prediction, balance, role and budget holds', { skip: !available && 'anvil or the forge build output is not available' }, async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(anvil, ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let up = false;
  while (Date.now() < deadline && !up) {
    try {
      const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      up = response.ok;
    } catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  try {
    assert.ok(up, 'anvil started');
    const summary = await runGenesisDeploymentDryRun({ rpcUrl, table });
    assert.equal(summary.status, 'passed', summary.failures.join('\n'));
    assert.equal(summary.checks.filter(c => !c.ok).length, 0);
    assert.ok(summary.checks.length >= 30);
    const report = renderDryRun(summary);
    assert.match(report, /^# K1-1 deployment dry run/);
    assert.doesNotMatch(report, /\p{Script=Han}/u);
  } finally {
    child.kill();
  }
});

test('DP03 the dry run refuses anything but a loopback RPC', async () => {
  await assert.rejects(() => runGenesisDeploymentDryRun({ rpcUrl: 'https://rpc.testnet.chain.robinhood.com', table }), /loopback/);
});
