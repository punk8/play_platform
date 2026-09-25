import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, encodeDeployData, http } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { buildInstrumentPlan, checkInstrument, InstrumentError, underlyingId } from './platform-rehearsal/deploy/instrument.ts';
import { deployInstrument, verifyInstrument } from './platform-rehearsal/deploy/instrument-chain.ts';
import { connect, loadArtifacts } from './platform-rehearsal/deploy/chain.ts';
import { MNEMONIC } from './platform-deploy-fixtures.mjs';

// One Stock Token instrument (K4): oracle, venue and adapter, planned in three consecutive nonces because the venue and
// the adapter name each other, deployed, and proved by reading every link back.
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const available = existsSync(anvil) && existsSync(path.join(OUT, 'UniswapV3StockTokenVenue.sol', 'UniswapV3StockTokenVenue.json'));
const accounts = Array.from({ length: 4 }, (_, i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const artifacts = available ? loadArtifacts(OUT) : null;
const a = n => `0x${n.toString(16).padStart(40, '0')}`;

const PLATFORM = { strategy: a(0x57), unit: a(0xc1), positionManager: a(0xc3), v3Factory: a(0xf1), swapRouter: a(0xf2), timelock: a(0x71), safe: a(0x5afe) };
const INSTRUMENT = {
  schemaVersion: 1, label: 'NVDA on the 0.05% USDG pool', chainId: 31337, underlying: 'NVDA', token: a(0xda), feed: a(0xfe),
  unitUsdFeed: 'none', sequencerFeed: 'none', sequencerGraceSeconds: 0, fee: 500, maxFeedAgeSeconds: 3600, poolWindowSeconds: 1800, maxSlippageBps: 100,
};

test('IN01 an instrument file is checked strictly and planned with the adapter the venue names', { skip: !available && 'forge build output not available' }, () => {
  assert.throws(() => checkInstrument({ ...INSTRUMENT, surprise: 1 }), /unknown key surprise/);
  assert.throws(() => checkInstrument({ ...INSTRUMENT, fee: 2500 }), /fee must be one of/);
  assert.throws(() => checkInstrument({ ...INSTRUMENT, feed: null }), /feed is required/);
  assert.throws(() => checkInstrument({ ...INSTRUMENT, sequencerFeed: a(0x5e) }), /sequencerGraceSeconds must be positive/);
  assert.throws(() => checkInstrument({ ...INSTRUMENT, underlying: 'nvidia corp' }), InstrumentError);
  const plan = buildInstrumentPlan({ params: INSTRUMENT, platform: PLATFORM, deployer: accounts[0].address, startNonce: 7 });
  assert.deepEqual(plan.deployments.map(d => [d.key, d.nonce]), [['stockOracle', 7], ['stockVenue', 8], ['stockAdapter', 9]]);
  const [oracle, venue, adapter] = plan.deployments;
  assert.equal(venue.args[0].adapter, adapter.address, 'the venue names the adapter deployed after it');
  assert.equal(adapter.args[3], venue.address, 'and the adapter names the venue');
  assert.equal(adapter.args[4], oracle.address);
  assert.equal(adapter.args[0], PLATFORM.strategy, 'the adapter answers to the strategy manager');
  assert.equal(plan.underlyingId, underlyingId('NVDA'), 'every adapter on NVDA shares one underlying id');
  for (const d of plan.deployments) {
    assert.doesNotThrow(() => encodeDeployData({ abi: artifacts.abi(d.artifact), bytecode: artifacts.bytecode(d.artifact), args: d.args }), `${d.key} arguments encode`);
  }
  // The approval is the existing Timelock action, aimed at this adapter and this underlying.
  assert.equal(plan.approval.calls[0].functionName, 'approveAdapter');
  assert.equal(plan.approval.calls[0].to, PLATFORM.strategy);
  assert.deepEqual(plan.approval.calls[0].args, [adapter.address, plan.underlyingId]);
  assert.throws(() => buildInstrumentPlan({ params: INSTRUMENT, platform: { ...PLATFORM, swapRouter: undefined }, deployer: accounts[0].address, startNonce: 0 }), /no "swapRouter"/);
});

async function startAnvil() {
  const port = 21000 + Math.floor(Math.random() * 20000);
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

test('IN02 the three deploy in their planned nonces and every link reads back from the chain', { skip: !available && 'anvil or the forge build output is not available', timeout: 180_000 }, async () => {
  const { child, rpcUrl } = await startAnvil();
  try {
    const connection = connect(rpcUrl, 31337);
    const outsider = accounts[3];
    const wallet = createWalletClient({ account: outsider, chain: connection.chain, transport: http(rpcUrl) });
    const deploy = async (artifact, args) => {
      const hash = await wallet.deployContract({ abi: artifacts.abi(artifact), bytecode: artifacts.bytecode(artifact), args, account: outsider, chain: connection.chain });
      return (await connection.pub.waitForTransactionReceipt({ hash })).contractAddress.toLowerCase();
    };
    // The world an instrument is deployed into: the settlement asset, the venue, the Stock Token and its feed.
    const unit = await deploy('MockERC20', ['Global Dollar', 'USDG', 6]);
    const positionManager = await deploy('MockPositionManager', []);
    const factory = (await connection.pub.readContract({ address: positionManager, abi: artifacts.abi('MockPositionManager'), functionName: 'factory' })).toLowerCase();
    const swapRouter = await deploy('MockSwapRouter', []);
    const token = await deploy('MockStockToken', ['NVIDIA', 'NVDA']);
    const feed = await deploy('MockChainlinkFeed', [8, 180_00000000n]);
    const platform = { ...PLATFORM, unit, positionManager, v3Factory: factory, swapRouter };
    const params = { ...INSTRUMENT, token, feed };
    const deployer = accounts[0];
    const plan = buildInstrumentPlan({ params, platform, deployer: deployer.address, startNonce: await connection.pub.getTransactionCount({ address: deployer.address }) });
    const sent = await deployInstrument(plan, { connection, account: deployer, artifacts });
    assert.deepEqual(sent.map(s => s.address), plan.deployments.map(d => d.address), 'every contract landed where it was planned');
    const checks = await verifyInstrument(plan, checkInstrument(params), platform, connection);
    const failed = checks.filter(c => !c.ok);
    assert.deepEqual(failed, [], failed.map(c => `${c.check}: ${c.detail}`).join('\n'));
    assert.equal(checks.length, 3 + 9 + 3);
    // A plan made for another deployer, or an already spent nonce, is refused before anything is sent.
    await assert.rejects(() => deployInstrument(plan, { connection, account: deployer, artifacts }), /planned at nonce/);
  } finally {
    child.kill();
  }
});
