import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, encodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { buildPlan } from '../tests/platform-rehearsal/deploy/plan';
import { buildProposal } from '../tests/platform-rehearsal/deploy/proposals';
import { callsBatch } from '../tests/platform-rehearsal/deploy/timelock';
import { connect, deployAndWire, executeBatch, executeOperation, loadArtifacts, manifest, scheduleBatch, scheduleOperation, verifyDeployment } from '../tests/platform-rehearsal/deploy/chain';
import { buildJobs, checkOperatorFile } from '../src/adapters/platform-operator/config';
import { runLoop } from '../src/adapters/platform-operator/runner';

// The operator, rehearsed end to end on a local chain that runs on real time, with real drand beacons:
// deploy (Dailypot + stage 1) -> wire through the Timelock -> open the PLAY season -> three wallets buy tickets
// -> the operator alone freezes, delivers the beacon, settles, pays the shares, sweeps, runs PLAY's four steps and,
// once the epoch closes, checkpoints, builds, proposes and publishes the reward roots -> the Safe confirms ->
// a wallet claims its POT with the published proof.
// Usage: run-operator-rehearsal.ts <out-dir>        (needs anvil and network access to the drand relays)
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const MNEMONIC = 'test test test test test test test test test test test junk';
const TABLE = JSON.parse(readFileSync(fileURLToPath(new URL('./pot-genesis-table.draft.json', import.meta.url)), 'utf8'));
const accounts = Array.from({ length: 10 }, (_, i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const [deployer, safe, guardian, cashAllocator, publisher, operator, volumeReporter, playPrice, strategist, outsider] = accounts;
const users = [strategist, volumeReporter, outsider];
const privateKeyOf = (i: number) => `0x${Buffer.from(mnemonicToAccount(MNEMONIC, { addressIndex: i }).getHdKey().privateKey!).toString('hex')}` as Hex;
const h = (text: string) => `0x${createHash('sha256').update(text).digest('hex')}` as Hex;

async function main(): Promise<void> {
  const outDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), `operator-rehearsal-${Date.now()}`));
  mkdirSync(outDir, { recursive: true });
  const lines: string[] = [];
  const say = (line: string) => { const stamped = `${new Date().toISOString()} ${line}`; lines.push(stamped); process.stderr.write(`${stamped}\n`); };
  const anvilBin = path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
  const port = 21000 + Math.floor(Math.random() * 9000);
  const anvil = spawn(anvilBin, ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => { checks.push({ check: name, ok, detail }); say(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`); };
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(rpcUrl, { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', headers: { 'content-type': 'application/json' } }); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
    const connection = connect(rpcUrl, 31337);
    const { pub, chain } = connection;
    const artifacts = loadArtifacts(OUT);
    const walletOf = (account: typeof deployer) => createWalletClient({ account, chain, transport: http(rpcUrl) });
    const deployOutside = async (artifact: string, args: unknown[]) => (await pub.waitForTransactionReceipt({ hash: await walletOf(outsider).deployContract({ abi: artifacts.abi(artifact), bytecode: artifacts.bytecode(artifact), args, account: outsider, chain }) })).contractAddress!.toLowerCase() as Address;
    const unit = await deployOutside('MockERC20', ['Test Dollar', 'U', 6]);
    const now = Number((await pub.getBlock()).timestamp);
    const supply = BigInt(4_020_000) * BigInt(10) ** BigInt(18);
    const seasonLine = (supply * BigInt(52)) / BigInt(100);
    const params = {
      schemaVersion: 1, label: 'operator rehearsal (local, real time, real drand)', network: { chainId: 31337 }, stages: ['dailypot', 'k1'],
      governance: { safe: safe.address, timelock: { deploy: true, address: null, minDelaySeconds: 30, executorsOpen: true }, guardian: guardian.address, cashAllocator: cashAllocator.address },
      operators: { publisher: publisher.address, buybackExecutor: operator.address, volumeReporter: volumeReporter.address, playPrice: playPrice.address, strategist: strategist.address },
      assets: { unit: { address: unit, decimals: 6, symbol: 'U' }, weth: null, positionManager: null },
      venues: {
        factory: null, router: null, potPoolFee: null, cashWethFee: null, ethUsdFeed: null, unitUsdFeed: null, sequencerFeed: null, sequencerGraceSeconds: null,
        maxFeedAgeSeconds: null, checkpointSpacingSeconds: null, buyback: { twapWindowSeconds: null, maxSpotDeviationBps: null, depthBandBps: null },
        bonds: { windowSeconds: null, validitySeconds: null, minDepth: null, depthBandBps: null },
      },
      calendar: { t0: now - 30, epochLengthSeconds: 600, seasonEpochs: 3 },
      dailypot: { t0: now - 86400 + 240, marginRounds: 1, community: guardian.address, channel: cashAllocator.address, registration: { agreementHash: h('dailypot agreement'), revenueScopeHash: h('dailypot revenue scope'), contributionRateBps: 1500, termEnd: now + 3 * 365 * 86400, settlementPolicy: 0 } },
      play: { name: 'Dailypot Play', symbol: 'PLAY', lines: [{ label: 'season-rewards', to: { ref: 'playSeason' }, amount: seasonLine.toString() }, { label: 'everything-else', to: outsider.address, amount: (supply - seasonLine).toString() }], stablecoinUnit: '1000000', playUnit: (BigInt(10) ** BigInt(18)).toString(), priceScale: (BigInt(10) ** BigInt(18)).toString() },
      pot: { genesisTable: TABLE, teamBeneficiary: outsider.address, ecosystemBeneficiary: guardian.address },
      rewards: { challengePeriodSeconds: 60 },
      houses: { charterName: null, charterSymbol: null, rightsManifestHash: null },
      seats: { potPerSeat: null, seatCap: null, minLockSeconds: null, exitCooldownSeconds: null },
      partner: { reviewPeriodSeconds: null }, nav: { challengePeriodSeconds: null },
    };
    // 1. Deploy and wire.
    const plan = buildPlan({ params, deployer: deployer.address, startNonce: await pub.getTransactionCount({ address: deployer.address }) });
    const stateFile = path.join(outDir, 'deploy-state.json');
    const state = await deployAndWire(plan, { connection, account: deployer, artifacts, stateFile, log: say });
    await scheduleBatch(plan, { connection, artifacts, proposer: { kind: 'eoa', account: safe }, stateFile, log: say });
    say('waiting 31s for the Timelock delay');
    await new Promise(r => setTimeout(r, 31_000));
    await pub.request({ method: 'evm_mine' as never });
    await executeBatch(plan, { connection, artifacts, executor: outsider, stateFile, log: say });
    const verification = await verifyDeployment(plan, { connection, artifacts, fromBlock: state.firstBlock! });
    check('the deployment verifies on chain', verification.every(c => c.ok), `${verification.filter(c => c.ok).length}/${verification.length}`);
    const deployed = manifest(plan, state, verification);
    writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(deployed, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
    const A = plan.addresses;

    // 2. The season is a decision: open it through the Timelock (B = the season line, r = 900 as the rules recommend).
    const season = buildProposal('open-play-season', A, { id: 1, budgetAtoms: seasonLine.toString(), reservedAtoms: seasonLine.toString(), rewardBasisPoints: 900 });
    const seasonBatch = callsBatch(season.calls, season.salt, artifacts.abi);
    await scheduleOperation(connection, { timelock: A.timelock, safe: A.safe, batch: seasonBatch, proposer: { kind: 'eoa', account: safe } });
    await new Promise(r => setTimeout(r, 31_000));
    await pub.request({ method: 'evm_mine' as never });
    await executeOperation(connection, { timelock: A.timelock, batch: seasonBatch, executor: outsider });
    say('the PLAY season is open');

    // 3. Three wallets buy tickets in round 1.
    const erc20 = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
    const rounds = parseAbi(['function buy(uint256)', 'function getRound(uint256) view returns ((uint8 status,bool jackpotClaimed,address winner,uint64 targetRound,uint256 totalTickets,uint256 jackpot,bytes32 ticketSetDigest,uint256 winningTicket))']);
    for (const [index, user] of users.entries()) {
      const w = walletOf(user);
      await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: unit, abi: erc20, functionName: 'mint', args: [user.address, BigInt(1000e6)], account: user, chain }) });
      await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: unit, abi: erc20, functionName: 'approve', args: [A.rounds, BigInt(1000e6)], account: user, chain }) });
      await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: A.rounds, abi: rounds, functionName: 'buy', args: [BigInt(20 * (index + 1))], account: user, chain }) });
    }
    say('three wallets bought 20, 40 and 60 tickets in round 1');

    // 4. The operator runs alone from here.
    process.env.REHEARSAL_OPERATOR_KEY = privateKeyOf(5);
    process.env.REHEARSAL_PUBLISHER_KEY = privateKeyOf(4);
    process.env.REHEARSAL_PLAY_PRICE_KEY = privateKeyOf(7);
    const leavesFile = path.join(outDir, 'published-leaves.json');
    const operatorFile = checkOperatorFile({
      rpcUrl, manifest: path.join(outDir, 'manifest.json'), artifacts: OUT, stateDir: path.join(outDir, 'operator-state'), intervalSeconds: 5, alertAfter: 3,
      keys: { operator: 'REHEARSAL_OPERATOR_KEY', publisher: 'REHEARSAL_PUBLISHER_KEY', playPrice: 'REHEARSAL_PLAY_PRICE_KEY' },
      jobs: {
        dailypot: { enabled: true, lookBack: 3, protocolId: 1 },
        beacon: { enabled: true, relays: ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh'], relayTimeoutMs: 10000, lookBack: 3 },
        play: { enabled: true, batch: 50, price: { kind: 'fixed', priceScaled: (BigInt(5) * BigInt(10) ** BigInt(16)).toString(), evidenceHash: h('rehearsal PLAY price 0.05 U') } },
        epochRewards: {
          enabled: true, logChunk: 5000,
          market: { kind: 'fixed', priceScaled: '10000', evidenceHash: h('rehearsal POT reference 0.01 U') },
          nav: { kind: 'fixed', priceScaled: '20000', evidenceHash: h('rehearsal NAV 0.02 U') },
          policy: {
            protocols: [{ protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: operator.address }],
            scheduleId: 1, tranchesBps: [10_000], rightsVersion: 'dailypot-user-rules-v1', eligibilityVersion: 'pol-eligibility-v1',
            units: { potUnit: (BigInt(10) ** BigInt(18)).toString(), stablecoinUnit: '1000000', priceScale: '1000000' },
            caps: { marketCapBps: 5000, navCapBps: 2500, singleDappCapBps: 2500, affiliatedCapBps: 2000 },
            launchApp: { protocolId: 1, perEpochAtoms: (BigInt(20_000) * BigInt(10) ** BigInt(18)).toString(), deadlineEpoch: 6 },
            maxAgeBlocks: 100000, graceSeconds: 20,
          },
          publish: { kind: 'file', path: leavesFile },
        },
        indexer: { enabled: false, url: 'http://127.0.0.1:1/unused', secretEnv: 'UNUSED' },
      },
      alerts: { webhookEnv: null },
    });
    const jobs = buildJobs(operatorFile, outDir);
    const record = (epochId: number) => { try { return JSON.parse(readFileSync(path.join(outDir, 'operator-state', 'epochs', `epoch-${String(epochId).padStart(5, '0')}.json`), 'utf8')); } catch { return null; } };
    let done = false;
    const deadline = Date.now() + 20 * 60_000;
    await runLoop(jobs, {
      stateDir: path.join(outDir, 'operator-state'), intervalSeconds: 5, maxStepsPerCycle: 10, alertAfter: 3, log: say,
      stopped: () => {
        const epoch1 = record(1);
        done = epoch1?.status === 'published' || epoch1?.status === 'empty' || epoch1?.status === 'paused';
        return done || Date.now() > deadline;
      },
      sleep: async ms => { await new Promise(r => setTimeout(r, ms)); await pub.request({ method: 'evm_mine' as never }); },
    });
    const round = await pub.readContract({ address: A.rounds, abi: rounds, functionName: 'getRound', args: [BigInt(1)] }) as unknown as { status: number; winner: string };
    check('round 1 was frozen, drawn from a real drand beacon and settled by the operator', round.status === 2, `status ${round.status}, winner ${round.winner}`);
    const sweptTreasury = await pub.readContract({ address: unit, abi: erc20, functionName: 'balanceOf', args: [A.treasury] });
    check('the protocol share reached the treasury', sweptTreasury === BigInt(18e6), `${sweptTreasury} atoms (15% of 120 tickets = 18 U)`);
    const playState = await pub.readContract({ address: A.playSeason, abi: parseAbi(['function roundStateOf(uint256) view returns ((uint8 phase,uint256 tallied,uint256 delivered,uint256 totalEligible,uint256 cap,uint256 quantity,uint256 committed,uint256 priceScaled))']), functionName: 'roundStateOf', args: [BigInt(1)] }) as unknown as { phase: number; committed: bigint };
    check('PLAY round 1 was tallied, opened, delivered and confirmed', playState.phase === 4, `phase ${playState.phase}, paid ${playState.committed}`);
    const epoch1 = record(1);
    check('epoch 1 roots were proposed and the claim proofs published', epoch1?.status === 'published', `${epoch1?.status}: ${(epoch1?.proposals ?? []).map((p: { rootId: number }) => p.rootId).join(', ')}`);

    // 5. The Safe confirms after the challenge period; a wallet claims with the published proof.
    if (epoch1?.status === 'published') {
      const safeFile = JSON.parse(readFileSync(epoch1.confirmFile, 'utf8')) as { transactions: { to: Address; data: Hex }[] };
      await new Promise(r => setTimeout(r, 62_000));
      await pub.request({ method: 'evm_mine' as never });
      for (const tx of safeFile.transactions) await pub.waitForTransactionReceipt({ hash: await walletOf(safe).sendTransaction({ account: safe, chain, to: tx.to, data: tx.data }) });
      const leaves = JSON.parse(readFileSync(leavesFile, 'utf8')) as { rootId: number; allocationId: number; beneficiary: string; houseId: number; rawAmountAtoms: string; trancheId: number; proof: Hex[] }[];
      const leaf = leaves.find(item => users.some(user => user.address.toLowerCase() === item.beneficiary.toLowerCase()))!;
      const user = users.find(u => u.address.toLowerCase() === leaf.beneficiary.toLowerCase())!;
      const pot = parseAbi(['function balanceOf(address) view returns (uint256)']);
      const before = await pub.readContract({ address: A.pot, abi: pot, functionName: 'balanceOf', args: [user.address] });
      const claim = encodeFunctionData({ abi: parseAbi(['function claim(uint256,uint256,uint256,uint256,uint256,bytes32[])']), functionName: 'claim', args: [BigInt(leaf.rootId), BigInt(leaf.allocationId), BigInt(leaf.houseId), BigInt(leaf.rawAmountAtoms), BigInt(leaf.trancheId), leaf.proof] });
      await pub.waitForTransactionReceipt({ hash: await walletOf(user).sendTransaction({ account: user, chain, to: A.rewardDistributor, data: claim }) });
      const after = await pub.readContract({ address: A.pot, abi: pot, functionName: 'balanceOf', args: [user.address] });
      check('a wallet claimed its POT with the proof the operator published', after - before === BigInt(leaf.rawAmountAtoms), `${after - before} of ${leaf.rawAmountAtoms} atoms`);
    }
  } finally {
    anvil.kill();
    writeFileSync(path.join(outDir, 'run.log'), `${lines.join('\n')}\n`);
    writeFileSync(path.join(outDir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
    const failed = checks.filter(c => !c.ok);
    process.stderr.write(`${checks.length - failed.length} of ${checks.length} checks passed\n`);
    process.exitCode = failed.length === 0 && checks.length >= 6 ? 0 : 1;
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
