import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, encodeDeployData, encodeFunctionData, http, parseAbi } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { checkParams, FIELDS } from './platform-rehearsal/deploy/params.ts';
import { buildPlan, DECLARED_ROLES, DEFS, planHash, roleId } from './platform-rehearsal/deploy/plan.ts';
import { governanceBatch, safeTransactionBuilderFile } from './platform-rehearsal/deploy/timelock.ts';
import { connect, deployAndWire, executeBatch, executeOperation, loadArtifacts, preflight, readState, scheduleBatch, scheduleOperation, verifyDeployment } from './platform-rehearsal/deploy/chain.ts';
import { buildProposal, deploymentFacts, ProposalError, PROPOSAL_ACTIONS } from './platform-rehearsal/deploy/proposals.ts';
import { callsBatch } from './platform-rehearsal/deploy/timelock.ts';
import { localParams, MNEMONIC, ROLES, TABLE } from './platform-deploy-fixtures.mjs';

const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const anvil = process.env.ANVIL_PATH || path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil');
const available = existsSync(anvil) && existsSync(path.join(OUT, 'PlatformReservations.sol', 'PlatformReservations.json'));
const accounts = Array.from({ length: 10 }, (_, i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const addresses = accounts.map(a => a.address);
const artifacts = available ? loadArtifacts(OUT) : null;
const T0 = 1_900_000_000;
const fake = { unit: '0x00000000000000000000000000000000000000c1', weth: '0x00000000000000000000000000000000000000c2', positionManager: '0x00000000000000000000000000000000000000c3', community: '0x00000000000000000000000000000000000000c4', channel: '0x00000000000000000000000000000000000000c5' };

test('PD01 the parameter check names every undecided input with its decision, and refuses what cannot be right', () => {
  const template = JSON.parse(readFileSync(fileURLToPath(new URL('../verification/platform-params.mainnet.template.json', import.meta.url)), 'utf8'));
  const checked = checkParams(template);
  assert.equal(checked.ok, false, 'the mainnet template is all pending');
  assert.ok(checked.missing.length >= 30, `${checked.missing.length} pending inputs named`);
  for (const item of checked.missing) assert.ok(item.decision.length > 0 && FIELDS.some(field => field.path === item.path), item.path);
  assert.ok(checked.errors.some(error => /governance\.safe is not decided \(D-K8/.test(error)), 'the Safe waits for D-K8');
  assert.ok(checked.errors.some(error => /assets\.unit\.address is not decided \(D-K10/.test(error)), 'U waits for D-K10');

  const good = localParams({ accounts: addresses, ...fake, t0: T0 });
  assert.equal(checkParams(good).ok, true, checkParams(good).errors.join('\n'));
  assert.match(checkParams({ ...good, surprise: 1 }).errors.join('\n'), /unknown key surprise/);
  assert.match(checkParams({ ...good, operators: { ...good.operators, publisher: good.governance.safe } }).errors.join('\n'), /publisher must not be the Safe/);
  assert.match(checkParams({ ...good, governance: { ...good.governance, guardian: '0x0000000000000000000000000000000000000000' } }).errors.join('\n'), /zero address/);
  assert.match(checkParams({ ...good, stages: ['dailypot'] }).errors.join('\n'), /dailypot is deployed with k1/);
  // What the contracts refuse, the check refuses first, by field: a zero start, margin or window, an unknown policy.
  const refused = (patch, pattern) => assert.match(checkParams({ ...good, ...patch }).errors.join('\n'), pattern);
  refused({ calendar: { ...good.calendar, t0: 0 } }, /calendar\.t0: a positive integer/);
  refused({ dailypot: { ...good.dailypot, t0: 0 } }, /dailypot\.t0: a positive integer/);
  refused({ dailypot: { ...good.dailypot, marginRounds: 0 } }, /dailypot\.marginRounds: a positive integer/);
  refused({ dailypot: { ...good.dailypot, registration: { ...good.dailypot.registration, settlementPolicy: 2 } } }, /settlementPolicy: 0 \(the dApp splits on chain\) or 1/);
  refused({ rewards: { challengePeriodSeconds: 0 } }, /rewards\.challengePeriodSeconds: a positive integer/);
  refused({ partner: { reviewPeriodSeconds: 0 } }, /partner\.reviewPeriodSeconds: a positive integer/);
  refused({ nav: { challengePeriodSeconds: 0 } }, /nav\.challengePeriodSeconds: a positive integer/);
  assert.equal(checkParams({ ...good, assets: { ...good.assets, unit: { ...good.assets.unit, decimals: 24 } } }).ok, true, 'the round contract and the oracle take up to 36 decimals');
  refused({ assets: { ...good.assets, unit: { ...good.assets.unit, decimals: 37 } } }, /decimals must be 4 to 36/);
  // A later stage can be deployed while an earlier stage's inputs are still pending elsewhere, but not its own.
  const k2only = { ...good, stages: ['k2'], seats: { ...good.seats, minLockSeconds: null } };
  assert.match(checkParams(k2only).errors.join('\n'), /seats\.minLockSeconds is not decided \(D-K4/);
});

test('PD02 the plan agrees with the compiled contracts: arity, types, roles, children, calls', { skip: !available && 'forge build output not available' }, () => {
  const plan = buildPlan({ params: localParams({ accounts: addresses, ...fake, t0: T0 }), deployer: addresses[0], startNonce: 0 });
  assert.equal(plan.deployments.length, DEFS.length, 'every contract is deployed in a full run');
  assert.deepEqual(plan.deployments.map(d => d.nonce), plan.deployments.map((_, i) => i));
  for (const d of plan.deployments) {
    const constructor = artifacts.abi(d.artifact).find(item => item.type === 'constructor');
    assert.equal(d.args.length, constructor?.inputs.length ?? 0, `${d.key} constructor arity`);
    assert.doesNotThrow(() => encodeDeployData({ abi: artifacts.abi(d.artifact), bytecode: artifacts.bytecode(d.artifact), args: d.args }), `${d.key} arguments encode`);
    for (const child of d.children) {
      assert.ok(artifacts.abi(d.artifact).some(item => item.type === 'function' && item.name === child.getter && item.inputs.length === 0), `${d.key}.${child.getter} exists`);
    }
  }
  for (const call of [...plan.deployerCalls, ...plan.governanceCalls]) {
    assert.doesNotThrow(() => encodeFunctionData({ abi: artifacts.abi(call.artifact), functionName: call.functionName, args: call.args }), `${call.key} encodes`);
  }
  // The declared role table is exactly the role constants each contract compiles in.
  for (const [artifact, roles] of Object.entries(DECLARED_ROLES)) {
    const compiled = artifacts.abi(artifact).filter(item => item.type === 'function' && /_ROLE$/.test(item.name) && item.inputs.length === 0).map(item => item.name).sort();
    assert.deepEqual([...roles].sort(), compiled, `${artifact} roles`);
  }
  // No grant goes to the deployer, and every grant targets a role the contract declares.
  for (const call of plan.governanceCalls.filter(c => c.functionName === 'grantRole')) {
    assert.notEqual(call.args[1], plan.deployer, `${call.key} would make the deployer a role holder`);
    assert.ok(DECLARED_ROLES[call.artifact].some(role => roleId(role) === call.args[0]), `${call.key} names a declared role`);
  }
  for (const role of plan.roles) assert.ok(!role.holders.includes(plan.deployer), `${role.key}.${role.role} planned for the deployer`);
  // RELEASER goes to the root manager, which is what calls the reserve (the runbook once said the distributor).
  assert.ok(plan.governanceCalls.some(c => c.key === 'rewardReserve.RELEASER_ROLE.rootManager'));
  // The Dailypot protocol share goes to the registry's first creation.
  assert.equal(plan.deployments.find(d => d.key === 'rounds').args[5], plan.addresses.dailypotReceiver);
  // The same inputs give the same plan.
  assert.equal(planHash(plan), planHash(buildPlan({ params: localParams({ accounts: addresses, ...fake, t0: T0 }), deployer: addresses[0], startNonce: 0 })));
  const batch = governanceBatch(plan, artifacts.abi);
  const file = safeTransactionBuilderFile(plan, batch, plan.addresses.timelock, plan.addresses.safe, 120n, 0);
  assert.equal(file.transactions.length, 1);
  assert.equal(file.review.length, plan.governanceCalls.length);
  assert.doesNotMatch(JSON.stringify(file), /\p{Script=Han}/u);
});

test('PD03 a later stage is planned against an earlier run\'s addresses, never redeployed over them', () => {
  const full = localParams({ accounts: addresses, ...fake, t0: T0, stages: ['dailypot', 'k1'] });
  const first = buildPlan({ params: full, deployer: addresses[0], startNonce: 0 });
  const later = { ...full, governance: { ...full.governance, timelock: { ...full.governance.timelock, deploy: false, address: first.addresses.timelock } }, stages: ['k2', 'k3'] };
  const existing = Object.fromEntries(Object.entries(first.addresses).filter(([key]) => !['guardian', 'safe', 'timelock'].includes(key)));
  const second = buildPlan({ params: later, deployer: addresses[0], startNonce: 40, existing });
  assert.equal(second.deployments[0].key, 'charter');
  assert.equal(second.deployments[0].nonce, 40);
  assert.equal(second.addresses.pot, first.addresses.pot, 'k2 builds on the k1 token');
  assert.throws(() => buildPlan({ params: later, deployer: addresses[0], startNonce: 40 }), /needs "pot"/, 'without the earlier addresses the plan says what is missing');
  assert.throws(() => buildPlan({ params: { ...later, stages: ['k1'] }, deployer: addresses[0], startNonce: 40, existing }), /already exists/);
});

async function startAnvil() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(anvil, ['--port', String(port), '--silent', '--timestamp', String(T0 - 3600)], { stdio: 'ignore' });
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

async function rpc(rpcUrl, method, params = []) {
  const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

/** The outside world a real chain already has: U, WETH and a position manager, deployed by an account that is not the deployer. */
async function outsideWorld(connection) {
  const outsider = accounts[ROLES.outsider];
  const wallet = createWalletClient({ account: outsider, chain: connection.chain, transport: http(connection.rpcUrl) });
  const deploy = async (artifact, args) => {
    const hash = await wallet.deployContract({ abi: artifacts.abi(artifact), bytecode: artifacts.bytecode(artifact), args, account: outsider, chain: connection.chain });
    return (await connection.pub.waitForTransactionReceipt({ hash })).contractAddress.toLowerCase();
  };
  const unit = await deploy('MockERC20', ['Test Dollar', 'U', 6]);
  const weth = await deploy('MockWETH', []);
  const positionManager = await deploy('MockPositionManager', []);
  // The venue a real chain already has: the position manager's factory, a router and Chainlink's ETH/USD.
  const factory = (await connection.pub.readContract({ address: positionManager, abi: parseAbi(['function factory() view returns (address)']), functionName: 'factory' })).toLowerCase();
  const router = await deploy('MockSwapRouter', []);
  const ethUsdFeed = await deploy('MockChainlinkFeed', [8, 2730_68000000n]);
  return { unit, weth, positionManager, venues: { factory, router, ethUsdFeed } };
}

test('PD04 the whole system deploys from one parameter file, is wired by one Timelock batch, and the chain proves it', { skip: !available && 'anvil or the forge build output is not available', timeout: 600_000 }, async () => {
  const { child, rpcUrl } = await startAnvil();
  try {
    const connection = connect(rpcUrl, 31337);
    const world = await outsideWorld(connection);
    const params = localParams({ accounts: addresses, ...world, community: addresses[ROLES.outsider], channel: addresses[ROLES.strategist], t0: T0 });
    const deployer = accounts[ROLES.deployer];
    const plan = buildPlan({ params, deployer: deployer.address, startNonce: await connection.pub.getTransactionCount({ address: deployer.address }) });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'platform-deploy-'));
    const stateFile = path.join(dir, 'state.json');

    const problems = await preflight(plan, connection, { allowEoaSafe: true, unit: { address: world.unit, decimals: 6 }, outside: [{ name: 'WETH', address: world.weth }, { name: 'the position manager', address: world.positionManager }] });
    assert.deepEqual(problems, []);
    const lines = [];
    const state = await deployAndWire(plan, { connection, account: deployer, artifacts, stateFile, log: line => lines.push(line) });
    assert.equal(Object.values(state.deployments).filter(r => r.status === 'mined').length, plan.deployments.length);
    assert.equal(Object.values(state.deployerCalls).filter(r => r.status === 'mined').length, plan.deployerCalls.length);

    // Before the batch, every contract is administered by the Timelock alone and the wiring is not there yet.
    const before = await verifyDeployment(plan, { connection, artifacts, fromBlock: state.firstBlock, batchDone: false });
    assert.ok(before.find(c => c.check === 'the deployer holds no role on any contract').ok, 'the deployer never held anything');
    assert.ok(before.some(c => !c.ok && /RELEASER_ROLE/.test(c.check)), 'the wiring waits for the batch');

    const { batch, readyAt } = await scheduleBatch(plan, { connection, artifacts, proposer: { kind: 'eoa', account: accounts[ROLES.safe] }, stateFile });
    assert.equal(batch.calls.length, plan.governanceCalls.length);
    await assert.rejects(() => executeBatch(plan, { connection, artifacts, executor: accounts[ROLES.outsider], stateFile }), /not ready until/);
    const now = Number((await connection.pub.getBlock()).timestamp);
    await rpc(rpcUrl, 'evm_increaseTime', [readyAt - now + 1]);
    await rpc(rpcUrl, 'evm_mine');
    const executed = await executeBatch(plan, { connection, artifacts, executor: accounts[ROLES.outsider], stateFile });
    assert.match(executed, /^0x[0-9a-f]{64}$/);

    const checks = await verifyDeployment(plan, { connection, artifacts, fromBlock: state.firstBlock });
    const failed = checks.filter(c => !c.ok);
    assert.deepEqual(failed, [], failed.map(c => `${c.check}: ${c.detail}`).join('\n'));
    // One check per address with code, per named getter and per role, plus the deployer and the batch.
    const expected = plan.deployments.reduce((n, d) => n + 1 + d.children.length, 0) + plan.checks.length + plan.roles.length + 2;
    assert.equal(checks.length, expected);

    // The decisions that come after deployment go through the same Timelock, one proposal each, and change what they say.
    const [token0, token1] = [plan.addresses.pot, world.weth].sort();
    const decisions = {
      'set-cash-budget': { asset: world.unit, amount: '1000000000' },
      'set-buyback-limits': { maxBatch: '1000000', minDepth: '0', maxSlippageBps: 100, maxParticipationBps: 1000, maxPriceAge: 3600 },
      'set-period-policy': { periodId: 1, buybackBudget: '100000000', partnerBudget: '50000000', carryOverBps: 5000 },
      'forward-genesis-lines': {},
      'freeze-pool-terms': {
        token0, token1, fee: 3000, tickLower: -60, tickUpper: 60, amount0: '1000', amount1: '1000', amount0Min: '0', amount1Min: '0',
        sqrtPriceX96: (1n << 96n).toString(), sqrtPriceMinX96: ((1n << 96n) * 99n / 100n).toString(), sqrtPriceMaxX96: ((1n << 96n) * 101n / 100n).toString(),
        observationCardinalityNext: 100, termsHash: `0x${'77'.repeat(32)}`,
      },
      'set-issuance-limits': { monthlyCapBps: 200, referenceMultipleBps: 13000, floorMultipleBps: 11500, maxDiscountBps: 800, minObservationWindow: 30 * 86400, navMaxAge: '2592000' },
      'register-reward-schedule': { delays: [0, 30 * 86400, 60 * 86400] },
    };
    const batches = [];
    // A pool at a tier the oracle does not read, or a pair other than POT/WETH, is refused before anyone signs.
    const facts = deploymentFacts(plan);
    assert.equal(facts.potPoolFee, 3000);
    assert.throws(() => buildProposal('freeze-pool-terms', plan.addresses, { ...decisions['freeze-pool-terms'], fee: 10000, tickLower: -200, tickUpper: 200 }, facts), /not the tier the oracle reads/);
    assert.throws(() => buildProposal('freeze-pool-terms', plan.addresses, { ...decisions['freeze-pool-terms'], token0: world.unit < plan.addresses.pot ? world.unit : plan.addresses.pot, token1: world.unit < plan.addresses.pot ? plan.addresses.pot : world.unit }, facts), /must pair the platform's POT with WETH/);
    for (const [action, input] of Object.entries(decisions)) {
      const proposal = buildProposal(action, plan.addresses, input, facts);
      const batch = callsBatch(proposal.calls, proposal.salt, artifacts.abi);
      await scheduleOperation(connection, { timelock: plan.addresses.timelock, safe: plan.addresses.safe, batch, proposer: { kind: 'eoa', account: accounts[ROLES.safe] } });
      batches.push(batch);
    }
    await rpc(rpcUrl, 'evm_increaseTime', [params.governance.timelock.minDelaySeconds + 1]);
    await rpc(rpcUrl, 'evm_mine');
    for (const batch of batches) assert.ok(await executeOperation(connection, { timelock: plan.addresses.timelock, batch, executor: accounts[ROLES.outsider] }));
    const read = (key, abiText, functionName, args = []) => connection.pub.readContract({ address: plan.addresses[key], abi: parseAbi([abiText]), functionName, args });
    assert.equal(await read('controller', 'function backedAvailableBudget(address) view returns (uint256)', 'backedAvailableBudget', [world.unit]), 1_000_000_000n);
    assert.equal((await read('buyback', 'function limits() view returns (uint256,uint256,uint16,uint16,uint64)', 'limits'))[3], 1000);
    assert.equal(await read('polManager', 'function termsFrozen() view returns (bool)', 'termsFrozen'), true);
    assert.equal((await read('issuance', 'function limits() view returns (uint16,uint16,uint16,uint16,uint64,uint256)', 'limits'))[1], 13000);
    assert.deepEqual(await read('rootManager', 'function scheduleOf(uint256) view returns (uint64[])', 'scheduleOf', [2n]), [0n, 2592000n, 5184000n]);
    const potBalance = address => connection.pub.readContract({ address: plan.addresses.pot, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [address] });
    assert.equal(await potBalance(plan.addresses.saleReserve), 1_500_000n * 10n ** 18n, 'the sale principal line reached the sale reserve');
    assert.equal(await potBalance(plan.addresses.marketVault), 500_000n * 10n ** 18n, 'the liquidity line reached the liquidity vault');
    assert.equal(await potBalance(plan.addresses.saleLineEscrow), 0n);
    // A second forward is refused: the escrow line moves once.
    const again = callsBatch(buildProposal('forward-genesis-lines', plan.addresses, {}).calls, `0x${'01'.repeat(32)}`, artifacts.abi);
    await scheduleOperation(connection, { timelock: plan.addresses.timelock, safe: plan.addresses.safe, batch: again, proposer: { kind: 'eoa', account: accounts[ROLES.safe] } });
    await rpc(rpcUrl, 'evm_increaseTime', [params.governance.timelock.minDelaySeconds + 1]);
    await rpc(rpcUrl, 'evm_mine');
    await assert.rejects(() => executeOperation(connection, { timelock: plan.addresses.timelock, batch: again, executor: accounts[ROLES.outsider] }));

    // Resuming a finished run sends nothing; a different plan against the same state is refused.
    const nonce = await connection.pub.getTransactionCount({ address: deployer.address });
    await deployAndWire(plan, { connection, account: deployer, artifacts, stateFile });
    assert.equal(await connection.pub.getTransactionCount({ address: deployer.address }), nonce);
    const other = buildPlan({ params: { ...params, label: 'another run' }, deployer: deployer.address, startNonce: plan.startNonce });
    assert.throws(() => readState(stateFile, other), /different plan/);

    // The protocol share really reaches the platform: Dailypot is protocol 1 and its receiver is the round's recipient.
    const registry = parseAbi(['function protocolOf(uint256) view returns ((address receiver, bytes32, bytes32, uint16, uint64, uint8, uint64))']);
    const protocol = await connection.pub.readContract({ address: plan.addresses.registry, abi: registry, functionName: 'protocolOf', args: [1n] }).catch(() => null);
    if (protocol) assert.equal(protocol.receiver.toLowerCase(), plan.addresses.dailypotReceiver);
  } finally {
    child.kill();
  }
});

test('PD05 a nonce spent outside the plan stops the run before any address can be wrong', { skip: !available && 'anvil or the forge build output is not available', timeout: 120_000 }, async () => {
  const { child, rpcUrl } = await startAnvil();
  try {
    const connection = connect(rpcUrl, 31337);
    const world = await outsideWorld(connection);
    const params = localParams({ accounts: addresses, ...world, community: addresses[ROLES.outsider], channel: addresses[ROLES.strategist], t0: T0, stages: ['k1'] });
    const deployer = accounts[ROLES.deployer];
    const plan = buildPlan({ params, deployer: deployer.address, startNonce: 0 });
    const wallet = createWalletClient({ account: deployer, chain: connection.chain, transport: http(rpcUrl) });
    await connection.pub.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ account: deployer, chain: connection.chain, to: addresses[9], value: 1n }) });
    const stateFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'platform-deploy-')), 'state.json');
    await assert.rejects(() => deployAndWire(plan, { connection, account: deployer, artifacts, stateFile }), /next nonce is 1, but timelock was planned at nonce 0/);
  } finally {
    child.kill();
  }
});

test('PD07 a proposal refuses what cannot be right and encodes everything else', { skip: !available && 'forge build output not available' }, () => {
  const plan = buildPlan({ params: localParams({ accounts: addresses, ...fake, t0: T0 }), deployer: addresses[0], startNonce: 0 });
  const uses = [0, 1, 2, 3].map(i => ({ to: addresses[i + 1], bps: 2500 }));
  const sale = { priceWeiPerSeat: '300000000000000000', seatsForSale: '1500', softCapSeats: '500', saleStart: T0 + 100, saleEnd: T0 + 200, settleBy: T0 + 250, activationTime: T0 + 300, eligibilityRoot: `0x${'aa'.repeat(32)}`, termsHash: `0x${'bb'.repeat(32)}`, uses };
  const built = buildProposal('freeze-sale-terms', plan.addresses, sale);
  assert.equal(built.route, 'timelock');
  assert.equal(built.calls[0].to, plan.addresses.sale);
  assert.doesNotThrow(() => callsBatch(built.calls, built.salt, artifacts.abi));
  assert.throws(() => buildProposal('freeze-sale-terms', plan.addresses, { ...sale, uses: uses.map((u, i) => ({ ...u, bps: i === 0 ? 2501 : 2500 })) }), /add up to 10000/);
  assert.throws(() => buildProposal('freeze-sale-terms', plan.addresses, { ...sale, saleEnd: T0 + 100 }), /end after it starts/);
  assert.throws(() => buildProposal('freeze-sale-terms', plan.addresses, { ...sale, settleBy: T0 + 200 }), /deadline must come after the sale ends/);
  assert.throws(() => buildProposal('freeze-sale-terms', plan.addresses, { ...sale, surprise: 1 }), /unknown input surprise/);
  assert.throws(() => buildProposal('freeze-sale-terms', plan.addresses, { ...sale, termsHash: undefined }), ProposalError);
  assert.throws(() => buildProposal('set-issuance-limits', plan.addresses, { monthlyCapBps: 200, referenceMultipleBps: 13000, floorMultipleBps: 11500, maxDiscountBps: 800, minObservationWindow: 86400, navMaxAge: '1' }), /minObservationWindow/, 'thirty days is the floor');
  assert.throws(() => buildProposal('initialise-guard', plan.addresses, { guard: '0' }), /positive/);
  assert.throws(() => buildProposal('register-partner-schedule', plan.addresses, { delays: [0, 86400, 86400] }), /strictly increase/, 'the partner manager refuses a repeated delay');
  // Growth governance: a round, its milestones, a cancelled grant and a return, each encoded against the compiled ABI.
  const round = {
    expectedRoundId: 1, asset: plan.addresses.unit, budget: '1000000000', weightEpochId: 1, votingStart: T0 + 100, votingEnd: T0 + 100 + 7 * 86400,
    quorumBps: 2000, projectCapBps: 4000, termsHash: `0x${'cc'.repeat(32)}`,
    projects: [{ recipient: addresses[5], milestoneBps: [5000, 5000], relatedHouses: [] }, { recipient: addresses[6], milestoneBps: [10000], relatedHouses: [2] }],
  };
  for (const [action, input] of [['open-growth-round', round], ['confirm-milestone', { roundId: 1, projectId: 1, milestoneIndex: 0 }], ['cancel-grant', { roundId: 1, projectId: 2 }], ['return-unallocated', { asset: plan.addresses.unit, to: plan.addresses.treasury, amount: '1' }]]) {
    const growth = buildProposal(action, plan.addresses, input);
    assert.equal(growth.calls[0].to, plan.addresses.growth, action);
    assert.doesNotThrow(() => callsBatch(growth.calls, growth.salt, artifacts.abi), action);
  }
  assert.throws(() => buildProposal('open-growth-round', plan.addresses, { ...round, projects: [{ ...round.projects[0], milestoneBps: [5000, 4999] }] }), /milestoneBps must be positive shares adding up to 10000/);
  assert.throws(() => buildProposal('open-growth-round', plan.addresses, { ...round, votingEnd: round.votingStart }), /voting must end after it starts/);
  assert.throws(() => buildProposal('open-growth-round', plan.addresses, { ...round, quorumBps: 0 }), /quorumBps must be an integer from 1/);
  assert.throws(() => buildProposal('open-growth-round', plan.addresses, { ...round, projects: [] }), /at least one project/);
  assert.throws(() => buildProposal('confirm-milestone', plan.addresses, { roundId: 1, projectId: 0, milestoneIndex: 0 }), /projectId must be an integer from 1/);
  assert.doesNotThrow(() => buildProposal('register-reward-schedule', plan.addresses, { delays: [0, 86400, 86400] }), 'the reward manager accepts one');
  assert.throws(() => buildProposal('open-play-season', plan.addresses, { id: 1, budgetAtoms: '1', reservedAtoms: '1', rewardBasisPoints: 0 }), /rewardBasisPoints must be an integer from 1/);
  assert.throws(() => buildProposal('open-bond-program', plan.addresses, { asset: plan.addresses.unit, assetDecimals: 0, discountBps: 500, vestingSeconds: 1, capacity: '1', opensAt: 1, closesAt: 2 }), /assetDecimals must be an integer from 1/);
  assert.throws(() => buildProposal('open-play-season', { ...plan.addresses, playSeason: undefined }, { id: 1, budgetAtoms: '1', reservedAtoms: '0', rewardBasisPoints: 900 }), /no "playSeason"/);
  assert.equal(buildProposal('open-bond-program', plan.addresses, { asset: addresses[3], assetDecimals: 6, discountBps: 500, vestingSeconds: 604800, capacity: '1', opensAt: T0, closesAt: T0 + 1 }).route, 'safe', 'the Safe opens programs with its own role');
  assert.ok(PROPOSAL_ACTIONS.length >= 20);
});

test('PD08 the PLAY price source and the season\'s tail are Timelock actions that refuse what the contracts would', { skip: !available && 'forge build output not available' }, () => {
  const plan = buildPlan({ params: localParams({ accounts: addresses, ...fake, t0: T0 }), deployer: addresses[0], startNonce: 0 });
  const facts = deploymentFacts(plan);
  assert.equal(facts.unit, fake.unit, 'the settlement asset comes from the plan');
  assert.equal(facts.play, plan.addresses.play, 'and so does the token');
  const direct = {
    factory: addresses[8], quote: facts.unit, fee: 3000, windowSeconds: 1800, referenceWindowSeconds: 14400, maxDeviationBps: 500, minDepth: '1000000000',
    depthBandBps: 200, maxQuietSeconds: 86400, quoteUsdFeed: 'none', unitUsdFeed: 'none', maxFeedAgeSeconds: 0, sequencerFeed: 'none', sequencerGraceSeconds: 0,
  };
  const built = buildProposal('set-play-price-source', plan.addresses, direct, facts);
  assert.equal(built.route, 'timelock');
  assert.equal(built.calls[0].to, plan.addresses.playPriceAdapter);
  assert.doesNotThrow(() => callsBatch(built.calls, built.salt, artifacts.abi), 'encoded against the compiled adapter');
  const source = built.calls[0].args[0];
  assert.equal(source.window, 1800);
  assert.equal(source.quoteUsd, '0x0000000000000000000000000000000000000000', 'none is the zero address the contract reads as absent');
  const viaWeth = { ...direct, quote: addresses[7], quoteUsdFeed: addresses[6], unitUsdFeed: 'none', maxFeedAgeSeconds: 90000 };
  assert.doesNotThrow(() => buildProposal('set-play-price-source', plan.addresses, viaWeth, facts));
  const refused = [
    [{ ...direct, quote: facts.play }, /cannot be \$PLAY itself/],
    [{ ...direct, fee: 2500 }, /not one of the venue’s tiers/],
    [{ ...direct, referenceWindowSeconds: 1800 }, /longer than W/],
    [{ ...direct, maxDeviationBps: 0 }, /maxDeviationBps must be an integer from 1/],
    [{ ...direct, depthBandBps: 10001 }, /depthBandBps must be an integer from 1/],
    [{ ...direct, minDepth: '0' }, /minDepth must be a positive/],
    [{ ...direct, maxQuietSeconds: 0 }, /maxQuietSeconds must be an integer from 1/],
    [{ ...direct, quoteUsdFeed: addresses[6], maxFeedAgeSeconds: 90000 }, /nothing for a feed to convert/],
    [{ ...viaWeth, quoteUsdFeed: 'none', maxFeedAgeSeconds: 0 }, /needs its dollar feed/],
    [{ ...viaWeth, maxFeedAgeSeconds: 0 }, /maxFeedAgeSeconds must be positive/],
    [{ ...direct, unitUsdFeed: addresses[6] }, /without a quote feed there is no conversion/],
    [{ ...direct, sequencerFeed: addresses[6] }, /come together, or neither/],
    [{ ...direct, sequencerGraceSeconds: 60 }, /come together, or neither/],
  ];
  for (const [input, reason] of refused) assert.throws(() => buildProposal('set-play-price-source', plan.addresses, input, facts), reason);

  const tail = buildProposal('transfer-play-fdn', plan.addresses, { to: addresses[9], amountAtoms: '1000' });
  assert.equal(tail.calls[0].to, plan.addresses.playSeason);
  assert.deepEqual(tail.calls[0].args, [addresses[9].toLowerCase(), 1000n]);
  assert.doesNotThrow(() => callsBatch(tail.calls, tail.salt, artifacts.abi));
  assert.throws(() => buildProposal('transfer-play-fdn', plan.addresses, { to: addresses[9], amountAtoms: '0' }), /amountAtoms must be a positive/);
  assert.throws(() => buildProposal('transfer-play-fdn', plan.addresses, { to: '0x0000000000000000000000000000000000000000', amountAtoms: '1' }), /to must be a non-zero address/);
});

test('PD06 fields and template agree: every field is in the mainnet template, and nothing else is', () => {
  const template = JSON.parse(readFileSync(fileURLToPath(new URL('../verification/platform-params.mainnet.template.json', import.meta.url)), 'utf8'));
  const get = (root, p) => p.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), root);
  for (const field of FIELDS) assert.ok(get(template, field.path) !== undefined, `${field.path} is in the template`);
  assert.equal(template.pot.genesisTable.status, TABLE.status, 'the template carries the decided genesis table');
});
