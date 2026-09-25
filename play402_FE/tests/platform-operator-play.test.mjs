import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, stringToHex, toHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { buildJobs, checkOperatorFile } from '../src/adapters/platform-operator/config.ts';

// The operator's PLAY job against the real contracts on a local chain: the price adapter, the season and the round
// contract, with a mock pool that opens after round 1 has ended. Round 1 can never be priced; round 2 can. The job
// has to record round 1's refusal against round 1 alone and take round 2 all the way (v1.3 page 13, ISOLATE-01).
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const available = existsSync(anvil) && existsSync(path.join(OUT, 'PlayPriceAdapter.sol', 'PlayPriceAdapter.json'))
  && existsSync(path.join(OUT, 'DailypotRounds.t.sol', 'DailypotRoundsHarness.json'));
const MNEMONIC = 'test test test test test test test test test test test junk';
const artifact = (file, name = file) => JSON.parse(readFileSync(path.join(OUT, `${file}.sol`, `${name}.json`), 'utf8'));
const DAY = 86_400;

async function startAnvil() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(anvil, ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (response.ok) return { child, url };
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error('anvil did not start');
}

test('OP18 on a local chain the PLAY job records a round that cannot be priced against that round alone, and takes the next round all the way', { skip: !available && 'anvil or the forge build output is not available', timeout: 300_000 }, async () => {
  const { child, url } = await startAnvil();
  try {
    const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url), pollingInterval: 50 });
    const testClient = createTestClient({ chain, mode: 'anvil', transport: http(url) });
    const accounts = Array.from({ length: 6 }, (_, i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
    const [admin, custodian, treasury, operator, publisher, buyer] = accounts;
    const wallet = account => createWalletClient({ account, chain, transport: http(url) });
    const deploy = async (art, args) => {
      const hash = await wallet(admin).deployContract({ abi: art.abi, bytecode: art.bytecode.object, args });
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
    };
    const write = async (account, address, art, functionName, args = []) => {
      const hash = await wallet(account).writeContract({ address, abi: art.abi, functionName, args });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, 'success', `${functionName} mined`);
    };
    const read = (address, art, functionName, args = []) => pub.readContract({ address, abi: art.abi, functionName, args });
    const warpTo = async timestamp => {
      await testClient.setNextBlockTimestamp({ timestamp: BigInt(timestamp) });
      await testClient.mine({ blocks: 1 });
    };

    const ERC20 = artifact('MockERC20');
    const ROUNDS = artifact('DailypotRounds.t', 'DailypotRoundsHarness');
    const ALLOCATION = artifact('PlayAllocation');
    const SEASON = artifact('PlaySeason');
    const READER = artifact('PlayPriceReader');
    const ADAPTER = artifact('PlayPriceAdapter');
    const FACTORY = artifact('MockV3', 'MockV3Factory');
    const POOL = artifact('MockV3', 'MockV3Pool');

    const now = Number((await pub.getBlock()).timestamp);
    const t0 = now + 600;
    const asset = await deploy(ERC20, ['Unit', 'U', 6]);
    const rounds = await deploy(ROUNDS, [asset, BigInt(t0), 40n, accounts[1].address, accounts[2].address, accounts[3].address]);
    const budget = 578_880n * 10n ** 18n;
    const supply = 4_020_000n * 10n ** 18n;
    const allocation = await deploy(ALLOCATION, ['Dailypot Play', 'PLAY', [{ label: stringToHex('rewards', { size: 32 }), to: custodian.address, amount: budget }, { label: stringToHex('everything-else', { size: 32 }), to: treasury.address, amount: supply - budget }]]);
    const play = await read(allocation, ALLOCATION, 'TOKEN');
    await write(admin, allocation, ALLOCATION, 'distribute');
    const season = await deploy(SEASON, [admin.address, play, rounds, 10n ** 6n, 10n ** 18n, 10n ** 18n]);
    const reader = await deploy(READER, []);
    const adapter = await deploy(ADAPTER, [admin.address, season, reader]);
    await write(admin, season, SEASON, 'grantRole', [await read(season, SEASON, 'PRICE_ROLE'), adapter]);
    await write(admin, season, SEASON, 'openSeason', [1n, budget, budget, 900n]);
    await write(custodian, play, ERC20, 'transfer', [season, budget]);

    // Somebody plays rounds 1 and 2.
    await write(admin, asset, ERC20, 'mint', [buyer.address, 1_000n * 10n ** 6n]);
    await write(buyer, asset, ERC20, 'approve', [rounds, 2n ** 255n]);
    await warpTo(t0 + 60);
    await write(buyer, rounds, ROUNDS, 'buy', [30n]);
    const end1 = t0 + DAY;
    const end2 = t0 + 2 * DAY;
    await warpTo(end1 + 10);
    await write(buyer, rounds, ROUNDS, 'buy', [40n]);

    // The PLAY market opens only after round 1 has ended, so round 1's window was never a market.
    const factory = await deploy(FACTORY, []);
    await write(admin, factory, FACTORY, 'createPool', [play, asset, 3000]);
    const pool = await read(factory, FACTORY, 'getPool', [play, asset, 3000]);
    const tick = play.toLowerCase() < asset.toLowerCase() ? -313265 : 313264;
    await write(admin, pool, POOL, 'initialize', [2n ** 96n, tick]);
    await write(admin, pool, POOL, 'setState', [2n ** 96n, tick, 10n ** 24n]);
    await write(admin, pool, POOL, 'setBufferSeconds', [30 * DAY]);
    await write(admin, adapter, ADAPTER, 'setSource', [{
      factory, quote: asset, fee: 3000, window: 1800, referenceWindow: 14_400, maxDeviationBps: 500, minDepth: 1_000n * 10n ** 6n,
      depthBandBps: 200, maxQuiet: DAY, quoteUsd: '0x0000000000000000000000000000000000000000', unitUsd: '0x0000000000000000000000000000000000000000',
      maxFeedAge: 0, sequencer: '0x0000000000000000000000000000000000000000', sequencerGrace: 0,
    }]);
    await warpTo(end2 - 7200);
    await write(admin, pool, POOL, 'setState', [2n ** 96n, tick, 10n ** 24n]);
    await warpTo(end2 + 60);
    // The cash branch locks both rounds; the draw itself never happens here, and PLAY does not wait for it.
    await write(admin, rounds, ROUNDS, 'freeze', [1n]);
    await write(admin, rounds, ROUNDS, 'freeze', [2n]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'op18-'));
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ chainId: 31337, addresses: { rounds, playSeason: season, playPriceAdapter: adapter }, firstBlock: 0 }));
    process.env.OP18_OPERATOR_KEY = toHex(operator.getHdKey().privateKey);
    process.env.OP18_PUBLISHER_KEY = toHex(publisher.getHdKey().privateKey);
    const file = checkOperatorFile({
      rpcUrl: url, manifest: 'manifest.json', artifacts: OUT, stateDir: 'state', intervalSeconds: 5, alertAfter: 3,
      keys: { operator: 'OP18_OPERATOR_KEY', publisher: 'OP18_PUBLISHER_KEY' },
      jobs: {
        dailypot: { enabled: false, lookBack: 3, protocolId: 1 },
        beacon: { enabled: false, relays: [], relayTimeoutMs: 1000, lookBack: 3 },
        play: { enabled: true, batch: 50, price: { kind: 'adapter' }, retrySeconds: 3600 },
        epochRewards: { enabled: false, logChunk: 5000, market: { kind: 'none' }, nav: { kind: 'none' }, policy: {}, publish: { kind: 'file', path: 'x' } },
        indexer: { enabled: false, url: '', secretEnv: 'X' },
      },
      alerts: { webhookEnv: null },
    });
    const job = buildJobs(file, dir).find(candidate => candidate.name === 'play');
    const lines = [];
    for (let i = 0; i < 12; i++) {
      const result = await job.step();
      lines.push(result.line);
      if (result.line.startsWith('nothing to do')) break;
    }
    const expected = [
      /^round 1: record refused, ObservationMissing\(1\); it waits 3600s and the other rounds go on$/,
      /^record round 2's price/,
      /^tally round 1/,
      /^tally round 2/,
      /^open round 2 at its recorded price/,
      /^deliver round 2/,
      /^confirm round 2/,
      /^nothing to do - round 1's price was refused and waits its retry; round 1 is tallied and waits for its price snapshot$/,
    ];
    assert.equal(lines.length, expected.length, lines.join('\n'));
    expected.forEach((pattern, i) => assert.match(lines[i], pattern));

    assert.equal((await read(season, SEASON, 'roundStateOf', [2n])).phase, 4, 'round 2 is confirmed');
    assert.equal((await read(season, SEASON, 'roundStateOf', [1n])).phase, 1, 'round 1 waits, tallied');
    assert.ok(await read(play, ERC20, 'balanceOf', [buyer.address]) > 0n, 'the buyer holds round 2\'s PLAY');
    const pendingFile = path.join(dir, 'state', 'play', 'pending.json');
    const pending = JSON.parse(readFileSync(pendingFile, 'utf8'));
    assert.deepEqual(Object.keys(pending), ['1:record'], 'recorded against round 1\'s own step, and nothing else');
    assert.equal(pending['1:record'].reason, 'ObservationMissing(1)');

    // Once its wait is over the step is tried again, from the same window: still refused, first seen unchanged.
    const firstSeen = pending['1:record'].firstSeen;
    writeFileSync(pendingFile, JSON.stringify({ '1:record': { ...pending['1:record'], retryAt: 0 } }));
    const again = await job.step();
    assert.match(again.line, /^round 1: record refused, ObservationMissing\(1\)/);
    assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8'))['1:record'].firstSeen, firstSeen);
  } finally {
    child.kill();
    delete process.env.OP18_OPERATOR_KEY;
    delete process.env.OP18_PUBLISHER_KEY;
  }
});
