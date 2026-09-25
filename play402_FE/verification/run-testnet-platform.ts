import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, encodeFunctionData, encodePacked, http, keccak256, parseAbi, stringToHex, type Abi, type Account, type Address, type Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount, type HDAccount } from 'viem/accounts';
import { buildPlan, roleId, type Plan } from '../tests/platform-rehearsal/deploy/plan';
import { buildProposal, deploymentFacts } from '../tests/platform-rehearsal/deploy/proposals';
import { callsBatch, type Batch } from '../tests/platform-rehearsal/deploy/timelock';
import { connect, deployAndWire, executeBatch, executeOperation, loadArtifacts, manifest, preflight, safeCall, scheduleBatch, scheduleOperation, verifyDeployment, type Proposer } from '../tests/platform-rehearsal/deploy/chain';
import { sqrtPriceX96AtTick } from '../src/adapters/platform-operator/v3-math';
import { checkOperatorFile } from '../src/adapters/platform-operator/config';
import { clients as operatorClients, readManifest } from '../src/adapters/platform-operator/chain';
import { navStep } from '../src/adapters/platform-operator/nav-chain';

// The whole platform on Robinhood testnet 46630, deployed and run the way mainnet will be: the deployment runbook
// executed from one parameter file, the governance batch proposed by the real 3-of-5 Safe and executed after the
// Timelock's real delay, every later decision through the same proposal builder, and then the operator service
// running on its own against the chain's own clock, with drand's real beacons.
//
//   run-testnet-platform.ts <env-file> <out-dir> setup --uniswap <node_modules dir>
//   run-testnet-platform.ts <env-file> <out-dir> operate [--hours N] [--site URL]
//   run-testnet-platform.ts <env-file> <out-dir> report
//   run-testnet-platform.ts <env-file> <out-dir> nav-fix --artifacts <forge out dir with the fixed NAVRegistry>
//
// What the chain does not have is stood in for and named: there is no Uniswap V3 on this testnet, so the canonical
// V3 code (npm @uniswap/v3-core 1.0.1, v3-periphery 1.4.4, swap-router-contracts 1.3.1, whose pool init code hash is
// the one chain 4663's own pools are at) is deployed from its published artifacts; no Chainlink, so a stand-in
// ETH/USD feed; no USDG, so a six-decimal test dollar. The founding sale, rehearsed on this chain in K2-8, is stood in
// for by a key granted the sale's two roles through the Timelock. Every key is a throwaway from the env file, which
// is never printed; the operator's keys reach its process through the environment and never touch the disk.
// `setup` and `operate` resume from <out-dir>/state.json. With `--site`, `operate` runs the production topology: the
// operator publishes claims to the site's Postgres (DATABASE_URL) and ticks the site's index route
// (PLATFORM_INDEXER_SECRET), and the wallets claim exactly what the site's own API serves them.
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const TABLE = JSON.parse(readFileSync(fileURLToPath(new URL('./pot-genesis-table.draft.json', import.meta.url)), 'utf8'));
const GOVERNANCE = fileURLToPath(new URL('../../output/k2-governance-testnet-2026-09-22/governance.json', import.meta.url));
const WETH = '0x7943e237c7f95da44e0301572d358911207852fa' as Address;
const E18 = BigInt(10) ** BigInt(18);
const E6 = BigInt(10) ** BigInt(6);
const ETH_USD = BigInt(273068000000);
const TIMELOCK_DELAY = 120;
const EPOCH = 1800;
const h = (text: string) => keccak256(stringToHex(text));
const RELAYS = ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh'];

type Step = Record<string, unknown>;
type State = { steps: Record<string, Step>; addresses: Record<string, Address>; params?: Record<string, unknown>; startNonce?: number; confirmed: Record<string, Hex[]>; claims: Record<string, Hex>; trades: number; lastTrade: number; lastFeed: number };

function readEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2].trim().replace(/^"(.*)"$/, '$1');
  }
  return values;
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

const json = (value: unknown) => `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main(): Promise<void> {
  const [envFile, outArg, command] = process.argv.slice(2);
  if (!envFile || !outArg || !['setup', 'operate', 'report', 'nav-fix'].includes(command ?? '')) {
    process.stderr.write('Usage: run-testnet-platform.ts <env-file> <out-dir> <setup|operate|report> [--uniswap DIR] [--hours N]\n');
    process.exitCode = 2;
    return;
  }
  const outDir = path.resolve(outArg);
  mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'run.log');
  const say = (line: string) => { const stamped = `${new Date().toISOString()} ${line}`; appendFileSync(logFile, `${stamped}\n`); process.stderr.write(`${stamped}\n`); };
  const stateFile = path.join(outDir, 'state.json');
  const state: State = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { steps: {}, addresses: {}, confirmed: {}, claims: {}, trades: 0, lastTrade: 0, lastFeed: 0 };
  // Merged with the file, not written over it: `nav-fix` runs beside `operate`, each with the state it read at its
  // start, and on 2026-09-23 the keeper's next save erased what `nav-fix` had recorded in between.
  const save = () => {
    const disk = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as State) : null;
    if (disk) {
      state.steps = { ...disk.steps, ...state.steps };
      state.confirmed = { ...disk.confirmed, ...state.confirmed };
      state.claims = { ...disk.claims, ...state.claims };
    }
    writeFileSync(stateFile, json(state));
  };

  const env = readEnv(envFile);
  for (const key of ['TESTNET_RPC_URL', 'TESTNET_CHAIN_ID', 'TESTNET_DEPLOYER_PRIVATE_KEY', 'TESTNET_ROLES_MNEMONIC', 'TESTNET_GOV_MNEMONIC', 'TESTNET_GUARDIAN_ADDRESS']) {
    if (!env[key]) throw new Error(`${key} is missing from the env file`);
  }
  const chainId = Number(env.TESTNET_CHAIN_ID);
  if (chainId !== 46630) throw new Error('this rehearsal runs on Robinhood testnet 46630 only');
  const rpcUrl = env.TESTNET_RPC_URL;
  const connection = connect(rpcUrl, chainId);
  const { pub, chain } = connection;
  const artifacts = loadArtifacts(OUT);
  const deployer = privateKeyToAccount(env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
  // Rehearsal keys from the roles mnemonic, at indexes of their own so no earlier run's state is in their way.
  const role = (i: number): HDAccount => mnemonicToAccount(env.TESTNET_ROLES_MNEMONIC, { addressIndex: 40 + i });
  const [publisher, operator, volumeReporter, buybackExecutor, playPrice, strategist, sale, trader, dappOperator, alice, bob, carol, house1, house2, community, channel, ecosystem] =
    Array.from({ length: 17 }, (_, i) => role(i));
  const wallets = [alice, bob, carol];
  const keyOf = (account: HDAccount) => `0x${Buffer.from(account.getHdKey().privateKey!).toString('hex')}` as Hex;
  const governance = JSON.parse(readFileSync(GOVERNANCE, 'utf8')) as { safe: Address; guardian: Address };
  const SAFE = governance.safe.toLowerCase() as Address;
  const GUARDIAN = env.TESTNET_GUARDIAN_ADDRESS.toLowerCase() as Address;
  const owners = [1, 2, 3].map(i => mnemonicToAccount(env.TESTNET_GOV_MNEMONIC, { addressIndex: i }));
  const proposer: Proposer = { kind: 'safe-owners', owners, relayer: deployer };

  const walletOf = (account: Account) => createWalletClient({ account, chain, transport: http(rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 60_000 }) });
  // The highest block one of this run's own transactions landed in. The public RPC is load-balanced, and a node
  // behind it can answer a read from before a transaction whose receipt another node has just returned; the first
  // run met exactly that (a ledger version read one block stale, and a Safe transaction reverted on the guard).
  let floor = BigInt(0);
  const receipt = async (hash: Hex, label: string) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (r.status !== 'success') throw new Error(`${label} reverted (${hash})`);
    if (r.blockNumber > floor) floor = r.blockNumber;
    return r;
  };
  /** Three owners sign, the deployer relays; the floor moves to the Safe transaction's block. */
  const viaSafe = async (to: Address, data: Hex): Promise<Hex> => {
    const hash = await safeCall(connection, { safe: SAFE, to, data, owners, relayer: deployer });
    const r = await pub.getTransactionReceipt({ hash });
    if (r.blockNumber > floor) floor = r.blockNumber;
    return hash;
  };
  /** A read taken at a block no older than this run's last transaction, retried until a node can answer it. */
  const fresh = async <T,>(read: (blockNumber: bigint) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      const head = await pub.getBlockNumber({ cacheTime: 0 });
      if (head >= floor) {
        try { return await read(head); } catch (error) { if (attempt >= 20) throw error; }
      }
      if (attempt >= 20) throw new Error(`the RPC stayed behind block ${floor}`);
      await sleep(1_000);
    }
  };
  const tx = async (account: Account, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], value?: bigint): Promise<Hex> => {
    const hash = await walletOf(account).writeContract({ address: to, abi, functionName, args: args as unknown[], account, chain, ...(value ? { value } : {}) });
    await receipt(hash, `${functionName} on ${to}`);
    return hash;
  };
  const deployRaw = async (abi: Abi, bytecode: Hex, args: readonly unknown[], label: string): Promise<Address> => {
    const hash = await walletOf(deployer).deployContract({ abi, bytecode, args: args as unknown[], account: deployer, chain });
    const r = await receipt(hash, `deploy ${label}`);
    say(`deployed ${label} at ${r.contractAddress} (gas ${r.gasUsed})`);
    return r.contractAddress!.toLowerCase() as Address;
  };
  const now = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  const balance = async (address: Address) => pub.getBalance({ address });
  const erc20 = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function totalSupply() view returns (uint256)']);
  const wethAbi = parseAbi(['function deposit() payable', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
  const routerAbi = parseAbi(['function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256)']);
  const npmAbi = parseAbi(['function createAndInitializePoolIfNecessary(address,address,uint24,uint160) payable returns (address)', 'function mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256)) payable returns (uint256,uint128,uint256,uint256)', 'function factory() view returns (address)', 'function WETH9() view returns (address)']);
  const step = async (name: string, run: () => Promise<Step>) => {
    if (state.steps[name]) return state.steps[name];
    say(`-- ${name}`);
    const result = await run();
    state.steps[name] = { ...result, at: new Date().toISOString() };
    save();
    say(`   ${name} done (deployer holds ${Number(await balance(deployer.address)) / 1e18} ETH)`);
    return state.steps[name];
  };
  const A = () => state.addresses;
  const planOf = (): Plan => buildPlan({ params: state.params!, deployer: deployer.address, startNonce: state.startNonce! });
  // A decision: each batch proposed by the Safe (three owners sign), the Timelock's delay waited out on the chain's
  // clock, then executed by anyone. Idempotent: a batch already scheduled or done is left as it is.
  const decide = async (items: readonly (readonly [string, Record<string, unknown>])[], extra: readonly Batch[] = []) => {
    const plan = planOf();
    const addresses = plan.addresses;
    const batches: Batch[] = [...extra];
    for (const [action, input] of items) {
      const proposal = buildProposal(action, addresses, input, deploymentFacts(plan));
      batches.push(callsBatch(proposal.calls, proposal.salt, artifacts.abi));
    }
    let readyAt = 0;
    for (const batch of batches) readyAt = Math.max(readyAt, (await scheduleOperation(connection, { timelock: addresses.timelock, safe: SAFE, batch, proposer, log: say })).readyAt);
    while ((await now()) < readyAt + 2) await sleep(5_000);
    for (const batch of batches) await executeOperation(connection, { timelock: addresses.timelock, batch, executor: deployer, log: say });
  };

  if (command === 'setup') {
    const uniswapDir = flag('uniswap');
    if (!uniswapDir) throw new Error('--uniswap <node_modules dir> is required: the directory npm installed @uniswap/v3-core, v3-periphery and swap-router-contracts into');
    say(`setup on chain ${chainId}; deployer ${deployer.address}; Safe ${SAFE}`);

    await step('safe', async () => {
      const safeAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)']);
      const onChain = (await pub.readContract({ address: SAFE, abi: safeAbi, functionName: 'getOwners' })).map(a => a.toLowerCase());
      const threshold = Number(await pub.readContract({ address: SAFE, abi: safeAbi, functionName: 'getThreshold' }));
      if (threshold !== 3 || onChain.length !== 5) throw new Error(`the Safe is ${threshold} of ${onChain.length}, the rehearsal needs 3 of 5`);
      for (const o of owners) if (!onChain.includes(o.address.toLowerCase())) throw new Error(`owner ${o.address} is not on the Safe`);
      return { threshold, owners: onChain.length };
    });

    await step('fund', async () => {
      const targets: [Account, bigint][] = [
        [operator, BigInt(300_000_000_000_000)], [publisher, BigInt(200_000_000_000_000)], [volumeReporter, BigInt(50_000_000_000_000)],
        [buybackExecutor, BigInt(80_000_000_000_000)], [playPrice, BigInt(50_000_000_000_000)], [sale, BigInt(80_000_000_000_000)],
        [trader, BigInt(250_000_000_000_000)], [dappOperator, BigInt(40_000_000_000_000)], [house1, BigInt(40_000_000_000_000)], [house2, BigInt(40_000_000_000_000)],
        ...wallets.map(w => [w, BigInt(50_000_000_000_000)] as [Account, bigint]),
      ];
      const sent: string[] = [];
      for (const [account, target] of targets) {
        const has = await balance(account.address);
        if (has >= target) continue;
        await receipt(await walletOf(deployer).sendTransaction({ account: deployer, chain, to: account.address, value: target - has }), 'fund');
        sent.push(`${account.address}:${target - has}`);
      }
      return { sent };
    });

    await step('uniswap', async () => {
      const load = (file: string) => JSON.parse(readFileSync(path.join(uniswapDir, file), 'utf8')) as { abi: Abi; bytecode: Hex };
      const F = load('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json');
      const P = load('@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json');
      const N = load('@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json');
      const R = load('@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json');
      const initCodeHash = keccak256(P.bytecode);
      if (initCodeHash !== '0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54') throw new Error(`the pool init code hash is ${initCodeHash}, not the canonical one`);
      const factory = await deployRaw(F.abi, F.bytecode, [], 'UniswapV3Factory');
      // The token descriptor only renders tokenURI; nothing here reads it, so it names no contract.
      const positionManager = await deployRaw(N.abi, N.bytecode, [factory, WETH, '0x0000000000000000000000000000000000000000'], 'NonfungiblePositionManager');
      const router = await deployRaw(R.abi, R.bytecode, ['0x0000000000000000000000000000000000000000', factory, positionManager, WETH], 'SwapRouter02');
      if ((await pub.readContract({ address: positionManager, abi: npmAbi, functionName: 'factory' })).toLowerCase() !== factory) throw new Error('position manager names another factory');
      Object.assign(state.addresses, { factory, positionManager, router });
      return { factory, positionManager, router, initCodeHash };
    });

    await step('outside', async () => {
      const unit = await deployRaw(artifacts.abi('MockERC20'), artifacts.bytecode('MockERC20'), ['Testnet Dollar', 'tUSD', 6], 'tUSD (six-decimal stand-in for the settlement asset)');
      const feed = await deployRaw(artifacts.abi('MockChainlinkFeed'), artifacts.bytecode('MockChainlinkFeed'), [8, ETH_USD], 'ETH/USD stand-in feed');
      await tx(deployer, feed, artifacts.abi('MockChainlinkFeed'), 'set', [ETH_USD, BigInt(await now())]);
      state.lastFeed = Date.now();
      Object.assign(state.addresses, { unit, feed });
      return { unit, feed };
    });

    await step('cash-pool', async () => {
      const { unit, positionManager } = A();
      const weth = BigInt(600_000_000_000_000);
      const usd = BigInt(1_638_408); // 0.0006 WETH at 2,730.68
      await tx(deployer, WETH, wethAbi, 'deposit', [], weth);
      await tx(deployer, unit, erc20, 'mint', [deployer.address, usd]);
      const [t0, t1] = unit < WETH ? [unit, WETH] : [WETH, unit];
      const tick = t0 === WETH ? -197_188 : 197_188;
      await tx(deployer, positionManager, npmAbi, 'createAndInitializePoolIfNecessary', [t0, t1, 500, sqrtPriceX96AtTick(tick)]);
      await tx(deployer, WETH, wethAbi, 'approve', [positionManager, weth]);
      await tx(deployer, unit, erc20, 'approve', [positionManager, usd]);
      const [a0, a1] = t0 === WETH ? [weth, usd] : [usd, weth];
      await tx(deployer, positionManager, npmAbi, 'mint', [[t0, t1, 500, -887_270, 887_270, a0, a1, BigInt(0), BigInt(0), deployer.address, BigInt(2) ** BigInt(40)]]);
      return { tick, weth: weth.toString(), usd: usd.toString() };
    });

    await step('params', async () => {
      const start = await now();
      const supply = BigInt(4_020_000) * E18;
      const seasonLine = (supply * BigInt(52)) / BigInt(100);
      const { unit, feed, factory, router, positionManager } = A();
      state.params = {
        schemaVersion: 1, label: 'testnet whole-system rehearsal 2026-09-23: the real Safe 3/5, the canonical Uniswap V3 code deployed here, a stand-in feed and settlement asset',
        network: { chainId }, stages: ['dailypot', 'k1', 'k2', 'k3', 'k4', 'k5'],
        governance: { safe: SAFE, timelock: { deploy: true, address: null, minDelaySeconds: TIMELOCK_DELAY, executorsOpen: true }, guardian: GUARDIAN, cashAllocator: SAFE },
        operators: { publisher: publisher.address, buybackExecutor: buybackExecutor.address, volumeReporter: volumeReporter.address, playPrice: playPrice.address, strategist: strategist.address },
        assets: { unit: { address: unit, decimals: 6, symbol: 'tUSD' }, weth: WETH, positionManager },
        venues: {
          factory, router, potPoolFee: 3000, cashWethFee: 500, ethUsdFeed: feed, unitUsdFeed: 'none', sequencerFeed: 'none', sequencerGraceSeconds: 0,
          maxFeedAgeSeconds: 7 * 86400, checkpointSpacingSeconds: 300,
          buyback: { twapWindowSeconds: 600, maxSpotDeviationBps: 500, depthBandBps: 200 },
          bonds: { windowSeconds: 30 * 86400, validitySeconds: 3600, minDepth: '1000', depthBandBps: 200 },
        },
        calendar: { t0: start - 60, epochLengthSeconds: EPOCH, seasonEpochs: 3 },
        dailypot: {
          t0: start - 86400 + 75 * 60, marginRounds: 1, community: community.address, channel: channel.address,
          registration: { agreementHash: h('testnet dailypot agreement'), revenueScopeHash: h('testnet dailypot revenue scope'), contributionRateBps: 1500, termEnd: start + 3 * 365 * 86400, settlementPolicy: 0 },
        },
        // Card 16 on a public chain, with draft values that are this network's only: nothing here is a PLAY decision.
        play: {
          name: 'Dailypot Play (testnet draft)', symbol: 'tPLAY',
          lines: [{ label: 'season-rewards', to: { ref: 'playSeason' }, amount: seasonLine.toString() }, { label: 'everything-else', to: ecosystem.address, amount: (supply - seasonLine).toString() }],
          stablecoinUnit: '1000000', playUnit: E18.toString(), priceScale: E18.toString(),
        },
        pot: { genesisTable: TABLE, teamBeneficiary: SAFE, ecosystemBeneficiary: ecosystem.address },
        rewards: { challengePeriodSeconds: 300 },
        houses: { charterName: 'Playpot House Charter (testnet)', charterSymbol: 'tCHARTER', rightsManifestHash: h('testnet rights manifest') },
        seats: { potPerSeat: (BigInt(1_000) * E18).toString(), seatCap: 5000, minLockSeconds: 180 * 86400, exitCooldownSeconds: 30 * 86400 },
        partner: { reviewPeriodSeconds: 300 },
        nav: { challengePeriodSeconds: 300 },
      };
      state.startNonce = await pub.getTransactionCount({ address: deployer.address, blockTag: 'pending' });
      save();
      writeFileSync(path.join(outDir, 'params.json'), json(state.params));
      return { start, startNonce: state.startNonce, roundOneEnds: start + 75 * 60 };
    });

    await step('deploy', async () => {
      const plan = planOf();
      const problems = await preflight(plan, connection, { unit: { address: A().unit, decimals: 6 }, outside: [{ name: 'weth', address: WETH }, { name: 'positionManager', address: A().positionManager }, { name: 'factory', address: A().factory }, { name: 'router', address: A().router }, { name: 'feed', address: A().feed }] });
      if (problems.length > 0) throw new Error(`preflight: ${problems.join('; ')}`);
      writeFileSync(path.join(outDir, 'plan.json'), json({ addresses: plan.addresses, deployments: plan.deployments.map(d => ({ key: d.key, nonce: d.nonce, address: d.address })) }));
      const deployStateFile = path.join(outDir, 'deploy-state.json');
      const deployState = await deployAndWire(plan, { connection, account: deployer, artifacts, stateFile: deployStateFile, log: say });
      const { readyAt } = await scheduleBatch(plan, { connection, artifacts, proposer, stateFile: deployStateFile, log: say });
      say(`the governance batch is scheduled by the Safe; executable at ${new Date(readyAt * 1000).toISOString()}`);
      while ((await now()) < readyAt + 2) await sleep(5_000);
      await executeBatch(plan, { connection, artifacts, executor: deployer, stateFile: deployStateFile, log: say });
      const verification = await verifyDeployment(plan, { connection, artifacts, fromBlock: deployState.firstBlock!, chunk: 9_000 });
      writeFileSync(path.join(outDir, 'verification.json'), json(verification));
      const failed = verification.filter(c => !c.ok);
      if (failed.length > 0) throw new Error(`verification failed: ${failed.map(c => JSON.stringify(c)).join('; ')}`);
      writeFileSync(path.join(outDir, 'manifest.json'), json(manifest(plan, deployState, verification)));
      Object.assign(state.addresses, plan.addresses);
      return { checks: verification.length, firstBlock: deployState.firstBlock };
    });

    const E = planOf().addresses;
    const unit = A().unit;
    await step('decide-1', async () => {
      const seasonLine = (BigInt(4_020_000) * E18 * BigInt(52)) / BigInt(100);
      // Rehearsal only: the key that stands in for the founding sale, granted the sale's two roles like any role.
      const saleRoles = callsBatch([
        { target: 'seats', to: E.seats, artifact: 'SeatController', functionName: 'grantRole', args: [roleId('SALE_ROLE'), sale.address.toLowerCase()] },
        { target: 'houses', to: E.houses, artifact: 'HouseRegistry', functionName: 'grantRole', args: [roleId('REGISTRAR_ROLE'), sale.address.toLowerCase()] },
      ], h('testnet sale stand-in'), artifacts.abi);
      await decide([
        ['forward-genesis-lines', {}],
        ['set-cash-budget', { asset: unit, amount: (BigInt(1_000) * E6).toString() }],
        ['set-buyback-limits', { maxBatch: (BigInt(50_000)).toString(), minDepth: '1', maxSlippageBps: 800, maxParticipationBps: 2000, maxPriceAge: 7 * 86400 }],
        ['set-period-policy', { periodId: 1, buybackBudget: (BigInt(100) * E6).toString(), partnerBudget: (BigInt(100) * E6).toString(), carryOverBps: 5000 }],
        ['set-issuance-limits', { monthlyCapBps: 200, referenceMultipleBps: 13000, floorMultipleBps: 11500, maxDiscountBps: 800, minObservationWindow: 30 * 86400, navMaxAge: String(7 * 86400) }],
        ['initialise-guard', { guard: '1' }],
        ['register-reward-schedule', { delays: [0, 600, 1200] }],
        ['open-play-season', { id: 1, budgetAtoms: seasonLine.toString(), reservedAtoms: seasonLine.toString(), rewardBasisPoints: 900 }],
      ], [saleRoles]);
      const schedule = await pub.readContract({ address: E.rootManager, abi: artifacts.abi('RewardRootManager'), functionName: 'scheduleOf', args: [BigInt(2)] }) as readonly bigint[];
      return { rewardSchedule2: schedule.map(Number) };
    });

    await step('pol-pool', async () => {
      const weth = BigInt(600_000_000_000_000);
      await tx(deployer, WETH, wethAbi, 'deposit', [], weth);
      await tx(deployer, WETH, wethAbi, 'transfer', [E.marketVault, weth]);
      // 2,000 POT against 0.0006 WETH: 3e-7 WETH per POT, about 0.00082 tUSD. A rehearsal price, and nothing else.
      const potAmount = BigInt(2_000) * E18;
      const potIs0 = E.pot < WETH;
      const [token0, token1] = potIs0 ? [E.pot, WETH] : [WETH, E.pot];
      const [amount0, amount1] = potIs0 ? [potAmount, weth] : [weth, potAmount];
      // The pool opens where the two frozen amounts balance: token1 per token0, as a tick.
      const tick = Math.round(Math.log(Number(amount1) / Number(amount0)) / Math.log(1.0001));
      const price = sqrtPriceX96AtTick(tick);
      await decide([['freeze-pool-terms', {
        token0, token1, fee: 3000, tickLower: -887_220, tickUpper: 887_220, amount0: amount0.toString(), amount1: amount1.toString(),
        amount0Min: ((amount0 * BigInt(90)) / BigInt(100)).toString(), amount1Min: ((amount1 * BigInt(90)) / BigInt(100)).toString(),
        sqrtPriceX96: price.toString(), sqrtPriceMinX96: ((price * BigInt(99)) / BigInt(100)).toString(), sqrtPriceMaxX96: ((price * BigInt(101)) / BigInt(100)).toString(),
        observationCardinalityNext: 100, termsHash: h('testnet pool terms'),
      }]]);
      await decide([
        ['open-initial-position', { deadline: (await now()) + 3600 }],
        ['open-period', { periodId: 1, surplus: (BigInt(200) * E6).toString(), approvedCosts: '0', lossToRecover: '0', cashFloor: '0', evidenceHash: h('testnet period 1 books') }],
      ]);
      const pool = await pub.readContract({ address: E.polManager, abi: artifacts.abi('POLManager'), functionName: 'pool' }) as Address;
      const slot0 = await pub.readContract({ address: pool, abi: parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)']), functionName: 'slot0' });
      if (slot0[0] !== price) throw new Error(`the pool opened at ${slot0[0]}, the terms froze ${price}`);
      state.addresses.potPool = pool.toLowerCase() as Address;
      return { pool, tick: slot0[1] };
    });

    await step('cash', async () => {
      const held = async (who: Address) => fresh(blockNumber => pub.readContract({ address: unit, abi: erc20, functionName: 'balanceOf', args: [who], blockNumber }));
      // Resumable: a first attempt may have minted and committed part of this already.
      if ((await held(E.treasury)) + (await held(E.buyback)) + (await held(E.partnerReserve)) === BigInt(0)) {
        await tx(deployer, unit, erc20, 'mint', [E.treasury, BigInt(500) * E6]);
      }
      const controller = artifacts.abi('CapitalAllocationController');
      const version = async () => fresh(blockNumber => pub.readContract({ address: E.controller, abi: controller, functionName: 'ledgerVersion', blockNumber }) as Promise<bigint>);
      // The cash allocator is the Safe here, as the parameter template recommends: every commitment is three signatures.
      const commit = async (useId: string, to: Address, amount: bigint) => {
        if ((await held(to)) >= amount) return 'already committed';
        return viaSafe(E.controller, encodeFunctionData({ abi: controller, functionName: 'commitCash', args: [unit, h(useId), to, amount, await version()] }));
      };
      const buyback = await commit('testnet buyback period 1', E.buyback, BigInt(50) * E6);
      const partner = await commit('testnet partner period 1', E.partnerReserve, BigInt(30) * E6);
      return { buyback, partner };
    });

    await step('houses', async () => {
      const seats = artifacts.abi('SeatController');
      await tx(sale, E.seats, seats, 'reserveSeats', [BigInt(3)]);
      await tx(sale, E.seats, seats, 'commitSeats', [BigInt(3)]);
      await tx(sale, E.houses, artifacts.abi('HouseRegistry'), 'register', [house1.address, true]);
      await tx(sale, E.houses, artifacts.abi('HouseRegistry'), 'register', [house2.address, true]);
      const activateAt = BigInt((await now()) + 45);
      await tx(sale, E.seats, seats, 'createPosition', [BigInt(1), BigInt(2), activateAt]);
      await tx(sale, E.seats, seats, 'createPosition', [BigInt(2), BigInt(1), activateAt]);
      while (BigInt(await now()) < activateAt + BigInt(2)) await sleep(5_000);
      await tx(house1, E.seats, seats, 'activate', [BigInt(1)]);
      await tx(house2, E.seats, seats, 'activate', [BigInt(2)]);
      return { houses: 2, seats: [2, 1] };
    });

    await step('tickets', async () => {
      const rounds = parseAbi(['function buy(uint256)', 'function currentRoundId() view returns (uint256)']);
      const roundId = Number(await pub.readContract({ address: E.rounds, abi: rounds, functionName: 'currentRoundId' }));
      if (roundId !== 1) throw new Error(`round ${roundId} is open; round 1 has already closed`);
      const counts = [20, 40, 60];
      for (const [i, w] of wallets.entries()) {
        await tx(deployer, unit, erc20, 'mint', [w.address, BigInt(counts[i]) * E6]);
        await tx(w, unit, erc20, 'approve', [E.rounds, BigInt(counts[i]) * E6]);
        await tx(w, E.rounds, rounds, 'buy', [BigInt(counts[i])]);
      }
      return { roundId, tickets: counts };
    });

    await step('trades', async () => {
      await tx(trader, WETH, wethAbi, 'deposit', [], BigInt(150_000_000_000_000));
      await tx(trader, WETH, wethAbi, 'approve', [A().router, BigInt(2) ** BigInt(255)]);
      await tx(trader, E.pot, erc20, 'approve', [A().router, BigInt(2) ** BigInt(255)]);
      for (let i = 0; i < 3; i++) await roundTrip();
      return { trades: state.trades };
    });

    await step('bond-program', async () => {
      const opensAt = await now();
      const proposal = buildProposal('open-bond-program', E, { asset: WETH, assetDecimals: 18, discountBps: 500, vestingSeconds: 3600, capacity: (BigInt(10_000) * E18).toString(), opensAt, closesAt: opensAt + 30 * 86400 });
      const hash = await viaSafe(E.bonds, encodeFunctionData({ abi: artifacts.abi('BondDepository'), functionName: 'openProgram', args: proposal.calls[0].args as unknown[] }));
      return { hash };
    });

    await step('operator-file', async () => {
      writeFileSync(path.join(outDir, 'operator.json'), json(operatorFile()));
      checkOperatorFile(operatorFile());
      return { file: 'operator.json' };
    });
    say('setup complete');
    return;
  }

  async function roundTrip(): Promise<void> {
    const E = planOf().addresses;
    const amount = BigInt(40_000_000_000_000);
    const balance = () => fresh(blockNumber => pub.readContract({ address: E.pot, abi: erc20, functionName: 'balanceOf', args: [trader.address], blockNumber }));
    const before = await balance();
    await tx(trader, A().router, routerAbi, 'exactInput', [{ path: encodePacked(['address', 'uint24', 'address'], [WETH, 3000, E.pot]), recipient: trader.address, amountIn: amount, amountOutMinimum: BigInt(1) }]);
    const got = (await balance()) - before;
    if (got <= BigInt(0)) throw new Error('the trader received no POT');
    await tx(trader, A().router, routerAbi, 'exactInput', [{ path: encodePacked(['address', 'uint24', 'address'], [E.pot, 3000, WETH]), recipient: trader.address, amountIn: got, amountOutMinimum: BigInt(1) }]);
    state.trades += 1;
    state.lastTrade = Date.now();
    save();
    say(`a trader bought ${got / E18} POT for 0.00004 WETH and sold it back`);
  }

  function operatorFile() {
    return {
      rpcUrl, manifest: 'manifest.json', artifacts: OUT, stateDir: 'operator-state', intervalSeconds: 20, alertAfter: 5,
      keys: { operator: 'TP_OPERATOR_KEY', publisher: 'TP_PUBLISHER_KEY', playPrice: 'TP_PLAY_PRICE_KEY', volumeReporter: 'TP_VOLUME_KEY', buybackExecutor: 'TP_BUYBACK_KEY' },
      jobs: {
        dailypot: { enabled: true, lookBack: 3, protocolId: 1 },
        beacon: { enabled: true, relays: RELAYS, relayTimeoutMs: 10_000, lookBack: 3 },
        play: { enabled: true, batch: 50, price: { kind: 'fixed', priceScaled: (BigInt(5) * BigInt(10) ** BigInt(16)).toString(), evidenceHash: h('testnet draft PLAY price 0.05 tUSD') } },
        epochRewards: {
          enabled: true, logChunk: 9_000,
          market: { kind: 'fixed', priceScaled: '800', evidenceHash: h('testnet POT reference price 0.0008 tUSD, the pool it was opened at') },
          nav: { kind: 'nav-registry', maxAgeSeconds: 4 * 3600, scaleDivisor: '1' },
          policy: {
            protocols: [{ protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: dappOperator.address }],
            scheduleId: 2, tranchesBps: [5000, 2500, 2500], rightsVersion: 'dailypot-user-rules-v1', eligibilityVersion: 'pol-eligibility-v1',
            units: { potUnit: E18.toString(), stablecoinUnit: '1000000', priceScale: '1000000' },
            caps: { marketCapBps: 5000, navCapBps: 2500, singleDappCapBps: 2500, affiliatedCapBps: 2000 },
            launchApp: { protocolId: 1, perEpochAtoms: (BigInt(20_000) * E18).toString(), deadlineEpoch: 12 },
            // Longer than the NAV job's grace plus the NAV challenge period (60 + 300 s): an epoch processed before its
            // own NAV is confirmed has no valid b, and V0.4 p20 pauses it. The first start used 60 s and would have.
            maxAgeBlocks: 2_000_000, graceSeconds: 900,
          },
          publish: { kind: 'file', path: 'published-leaves.json' },
        },
        indexer: { enabled: false, url: 'http://127.0.0.1:1/unused', secretEnv: 'UNUSED' },
        oracle: { enabled: true },
        bondQuotes: { enabled: true, refreshBeforeSeconds: 600, leadSeconds: 0 },
        volume: { enabled: true, logChunk: 9_000, maxBlocksPerStep: 400_000, minReportIntervalSeconds: 900 },
        buyback: { enabled: true, rules: [{ destination: 'Burn', maxSpendAtoms: '20000', minIntervalSeconds: 1800, slippageBps: 800 }] },
        nav: {
          enabled: true, algorithmVersion: 'nav-simplified-v1', holders: ['treasury', 'buyback', 'marketVault', 'partnerReserve'],
          assets: [{ address: A().unit, symbol: 'tUSD', decimals: 6, price: 'unit' }, { address: WETH, symbol: 'WETH', decimals: 18, price: 'weth' }],
          includePol: true, strategies: [], liabilities: [], graceSeconds: 60,
        },
        partner: { enabled: true, assets: [A().unit], scheduleId: 1, tranchesBps: [10_000], calculationVersion: 'partner-engine-v1', rightsVersion: 'house-rights-v1', graceSeconds: 60, publish: { kind: 'file', path: 'partner-allocations.json' } },
      },
      alerts: { webhookEnv: null },
    };
  }

  const site = flag('site')?.replace(/\/$/, '');
  if (command === 'operate') {
    if (!state.steps['operator-file']) throw new Error('run setup first');
    const hours = Number(flag('hours') ?? '4');
    const extraEnv: Record<string, string> = {};
    if (site) {
      const databaseUrl = process.env.DATABASE_URL;
      const secret = process.env.PLATFORM_INDEXER_SECRET;
      if (!databaseUrl || !secret) throw new Error('--site needs DATABASE_URL and PLATFORM_INDEXER_SECRET in the environment');
      const file = operatorFile();
      const pg = { kind: 'postgres', databaseUrlEnv: 'TP_DATABASE_URL' } as const;
      const withSite = {
        ...file,
        jobs: {
          ...file.jobs,
          epochRewards: { ...file.jobs.epochRewards, publish: pg },
          partner: { ...file.jobs.partner, publish: pg },
          indexer: { enabled: true, url: `${site}/api/platform/index`, secretEnv: 'TP_INDEXER_SECRET' },
        },
      };
      // --nav-fixed <priceScaled>:<evidenceHash>: the deployed NAVRegistry cannot record a snapshot on this chain
      // (its range check compares an L2 block with `block.number`, which Arbitrum chains report as the parent
      // chain's), so the NAV the job computed is used as a fixed input, named by its evidence, and the job is off.
      const navFixed = flag('nav-fixed');
      if (navFixed) {
        const [priceScaled, evidenceHash] = navFixed.split(':');
        Object.assign(withSite.jobs, {
          epochRewards: { ...withSite.jobs.epochRewards, nav: { kind: 'fixed', priceScaled, evidenceHash } },
          nav: { ...withSite.jobs.nav, enabled: false },
        });
        say(`the NAV is a fixed input for this run: ${priceScaled} per whole POT, evidence ${evidenceHash}; the NAV job is off`);
      }
      checkOperatorFile(withSite);
      writeFileSync(path.join(outDir, 'operator.json'), json(withSite));
      Object.assign(extraEnv, { TP_DATABASE_URL: databaseUrl, TP_INDEXER_SECRET: secret });
      say(`site mode: claims are published to the site's database and served by ${site}; the operator ticks its indexer`);
    }
    const stopAt = Date.now() + hours * 3_600_000;
    const operatorLog = path.join(outDir, 'operator.log');
    const child = spawn(path.join(path.dirname(OUT), '../play402_FE/node_modules/.bin/tsx'), [fileURLToPath(new URL('./run-platform-operator.ts', import.meta.url)), path.join(outDir, 'operator.json')], {
      cwd: outDir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv, TP_OPERATOR_KEY: keyOf(operator), TP_PUBLISHER_KEY: keyOf(publisher), TP_PLAY_PRICE_KEY: keyOf(playPrice), TP_VOLUME_KEY: keyOf(volumeReporter), TP_BUYBACK_KEY: keyOf(buybackExecutor) },
    });
    child.stdout.on('data', chunk => appendFileSync(operatorLog, chunk));
    child.stderr.on('data', chunk => appendFileSync(operatorLog, chunk));
    say(`operator service started (pid ${child.pid}); the keeper plays the Safe's owners, the wallets and a trader until ${new Date(stopAt).toISOString()}`);
    let stop = false;
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop = true; });
    const E = planOf().addresses;
    const stateDir = path.join(outDir, 'operator-state');
    const logged = new Set<string>();
    const once = (key: string, line: string) => { if (!logged.has(key)) { logged.add(key); say(line); } };
    while (!stop && Date.now() < stopAt && child.exitCode === null) {
      try {
        await keeper(E, stateDir, once);
        if (await finished(E)) { say('every check the rehearsal waits for is done'); break; }
      } catch (error) {
        say(`keeper: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      }
      await sleep(30_000);
    }
    child.kill('SIGTERM');
    say(`operator service stopped (exit ${child.exitCode ?? 'signalled'})`);
    return;
  }

  // The Safe's owners, the wallets and a trader: what people do while the operator runs.
  async function keeper(E: Plan['addresses'], stateDir: string, once: (key: string, line: string) => void): Promise<void> {
    // 1. Every file the operator wrote for the Safe, executed as soon as the chain would accept it.
    for (const file of safeFiles(stateDir)) {
      if (state.confirmed[file]) continue;
      const document = JSON.parse(readFileSync(path.join(stateDir, file), 'utf8')) as { transactions: { to: Address; data: Hex }[] };
      try {
        for (const t of document.transactions) await pub.call({ account: SAFE, to: t.to, data: t.data });
      } catch (error) {
        once(`${file}:wait`, `the Safe waits on ${file}: ${error instanceof Error ? (error.message.match(/reverted with the following reason:\n(.*)|Error: (\w+)/)?.[0] ?? error.message.split('\n')[0]) : String(error)}`);
        continue;
      }
      const hashes: Hex[] = [];
      for (const t of document.transactions) hashes.push(await viaSafe(t.to, t.data));
      state.confirmed[file] = hashes;
      save();
      say(`the Safe (3 of 5) executed ${file}: ${hashes.join(', ')}`);
    }
    // 2. Reward leaves of the wallets and the dApp operator, each tranche claimed once it opens. With a site, each
    // wallet asks the site's API what it may claim, as a person would, and claims exactly that.
    if (site) {
      type SiteLeaf = { rootId: number; allocationId: number; trancheId: number; status: string; unlockAt: number | null; claim: { rootId: string; allocationId: string; houseId: string; rawAmount: string; trancheId: string; proof: Hex[] } };
      for (const account of [...wallets, dappOperator]) {
        const response = await fetch(`${site}/api/platform/distributions/${account.address}`, { cache: 'no-store' });
        if (!response.ok) { once(`site:${account.address}:${response.status}`, `the site answered ${response.status} for ${account.address}'s distributions`); continue; }
        const body = await response.json() as { leaves: SiteLeaf[] };
        for (const leaf of body.leaves) {
          const key = `pol:${leaf.rootId}:${leaf.trancheId}:${leaf.allocationId}`;
          if (state.claims[key]) continue;
          if (leaf.status !== 'claimable') { once(`${key}:${leaf.status}`, `the site shows ${key} as ${leaf.status}${leaf.unlockAt ? ` (opens ${new Date(leaf.unlockAt * 1000).toISOString()})` : ''}`); continue; }
          const c = leaf.claim;
          state.claims[key] = await tx(account, E.rewardDistributor, artifacts.abi('RewardDistributor'), 'claim', [BigInt(c.rootId), BigInt(c.allocationId), BigInt(c.houseId), BigInt(c.rawAmount), BigInt(c.trancheId), c.proof]);
          save();
          say(`${account.address} claimed ${key} as the site served it: ${c.rawAmount} POT atoms`);
        }
      }
      type SiteAllocation = { rootId: number; allocationId: number; houseId: number; asset: Address; amount: string; trancheId: number; proof: Hex[]; status: string };
      for (const account of [house1, house2]) {
        const response = await fetch(`${site}/api/platform/operating/${account.address}`, { cache: 'no-store' });
        if (!response.ok) { once(`site:op:${account.address}:${response.status}`, `the site answered ${response.status} for ${account.address}'s operating allocations`); continue; }
        const body = await response.json() as { allocations: SiteAllocation[] };
        for (const c of body.allocations) {
          const key = `partner:${c.rootId}:${c.trancheId}:${c.allocationId}`;
          if (state.claims[key]) continue;
          if (c.status !== 'claimable') { once(`${key}:${c.status}`, `the site shows ${key} as ${c.status}`); continue; }
          state.claims[key] = await tx(account, E.partnerDistributor, artifacts.abi('PartnerDistributor'), 'claim', [BigInt(c.rootId), BigInt(c.allocationId), BigInt(c.houseId), c.asset, BigInt(c.amount), BigInt(c.trancheId), c.proof]);
          save();
          say(`House ${c.houseId} claimed ${key} as the site served it: ${c.amount} tUSD atoms`);
        }
      }
    }
    const leavesFile = path.join(outDir, 'published-leaves.json');
    if (!site && existsSync(leavesFile)) {
      const mine = new Map([...wallets, dappOperator].map(a => [a.address.toLowerCase(), a]));
      const leaves = JSON.parse(readFileSync(leavesFile, 'utf8')) as { rootId: number; allocationId: number; beneficiary: string; houseId: number; rawAmountAtoms: string; trancheId: number; proof: Hex[] }[];
      const t = BigInt(await now());
      for (const leaf of leaves) {
        const key = `pol:${leaf.rootId}:${leaf.trancheId}:${leaf.allocationId}`;
        const account = mine.get(leaf.beneficiary.toLowerCase());
        if (!account || state.claims[key]) continue;
        let opens: bigint;
        try {
          opens = await pub.readContract({ address: E.rootManager, abi: artifacts.abi('RewardRootManager'), functionName: 'trancheUnlockTime', args: [BigInt(leaf.rootId), BigInt(leaf.trancheId)] }) as bigint;
        } catch { continue; }
        if (t < opens) { once(`${key}:locked`, `${key} opens at ${new Date(Number(opens) * 1000).toISOString()}`); continue; }
        state.claims[key] = await tx(account, E.rewardDistributor, artifacts.abi('RewardDistributor'), 'claim', [BigInt(leaf.rootId), BigInt(leaf.allocationId), BigInt(leaf.houseId), BigInt(leaf.rawAmountAtoms), BigInt(leaf.trancheId), leaf.proof]);
        save();
        say(`${account.address} claimed ${key}: ${leaf.rawAmountAtoms} POT atoms`);
      }
    }
    // 3. The Houses' partner claims.
    const partnerFile = path.join(outDir, 'partner-allocations.json');
    if (!site && existsSync(partnerFile)) {
      const mine = new Map([house1, house2].map(a => [a.address.toLowerCase(), a]));
      const claims = (JSON.parse(readFileSync(partnerFile, 'utf8')) as { allocations: { rootId: number; allocationId: number; houseId: number; asset: Address; amount: string; trancheId: number; beneficiary: string; proof: Hex[] }[] }).allocations;
      for (const c of claims) {
        const key = `partner:${c.rootId}:${c.trancheId}:${c.allocationId}`;
        const account = mine.get(c.beneficiary.toLowerCase());
        if (!account || state.claims[key]) continue;
        try {
          await pub.simulateContract({ address: E.partnerDistributor, abi: artifacts.abi('PartnerDistributor'), functionName: 'claim', args: [BigInt(c.rootId), BigInt(c.allocationId), BigInt(c.houseId), c.asset, BigInt(c.amount), BigInt(c.trancheId), c.proof], account });
        } catch { once(`${key}:wait`, `${key} is not claimable yet`); continue; }
        state.claims[key] = await tx(account, E.partnerDistributor, artifacts.abi('PartnerDistributor'), 'claim', [BigInt(c.rootId), BigInt(c.allocationId), BigInt(c.houseId), c.asset, BigInt(c.amount), BigInt(c.trancheId), c.proof]);
        save();
        say(`House ${c.houseId} claimed ${key}: ${c.amount} tUSD atoms`);
      }
    }
    // 4. A market that trades now and then, and a feed that answers on its heartbeat.
    if (Date.now() - state.lastTrade > 20 * 60_000 && state.trades < 12) await roundTrip();
    if (Date.now() - state.lastFeed > 6 * 3_600_000) {
      await tx(deployer, A().feed, artifacts.abi('MockChainlinkFeed'), 'set', [ETH_USD, BigInt(await now())]);
      state.lastFeed = Date.now();
      save();
    }
  }

  function safeFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    const walk = (sub: string) => {
      for (const entry of readdirSync(path.join(dir, sub), { withFileTypes: true })) {
        const rel = path.join(sub, entry.name);
        if (entry.isDirectory()) walk(rel);
        else if (entry.name.endsWith('.safe.json')) out.push(rel);
      }
    };
    walk('');
    return out.sort();
  }

  async function finished(E: Plan['addresses']): Promise<boolean> {
    const checks = await evaluate(E);
    return checks.every(c => c.ok);
  }

  async function evaluate(E: Plan['addresses']): Promise<{ check: string; ok: boolean; detail: string }[]> {
    const checks: { check: string; ok: boolean; detail: string }[] = [];
    const add = (check: string, ok: boolean, detail: string) => checks.push({ check, ok, detail });
    const verification = existsSync(path.join(outDir, 'verification.json')) ? JSON.parse(readFileSync(path.join(outDir, 'verification.json'), 'utf8')) as { ok: boolean }[] : [];
    add('the runbook deploys the whole platform and the Safe-proposed batch verifies', verification.length > 0 && verification.every(c => c.ok), `${verification.filter(c => c.ok).length}/${verification.length} on-chain checks`);
    const round = await pub.readContract({ address: E.rounds, abi: parseAbi(['function getRound(uint256) view returns ((uint8 status,bool jackpotClaimed,address winner,uint64 targetRound,uint256 totalTickets,uint256 jackpot,bytes32 ticketSetDigest,uint256 winningTicket))']), functionName: 'getRound', args: [BigInt(1)] }) as unknown as { status: number; targetRound: bigint; winningTicket: bigint };
    add('Dailypot round 1 frozen, bound to a future drand round, fulfilled and settled by the operator', round.status === 2, `status ${round.status}, drand round ${round.targetRound}, ticket ${round.winningTicket}`);
    const play = await pub.readContract({ address: E.playSeason, abi: parseAbi(['function roundStateOf(uint256) view returns ((uint8 phase,uint256 tallied,uint256 delivered,uint256 totalEligible,uint256 cap,uint256 quantity,uint256 committed,uint256 priceScaled))']), functionName: 'roundStateOf', args: [BigInt(1)] }) as unknown as { phase: number; committed: bigint };
    add('PLAY round 1 tallied, opened, delivered and confirmed (card 16, testnet draft values)', play.phase === 4, `phase ${play.phase}, ${play.committed} atoms paid`);
    // The registry deployed first cannot record a snapshot on this chain (`nav-fix` above); the corrected one can.
    const navs = safeFiles(path.join(outDir, 'operator-state')).filter(f => f.includes('nav-epoch'));
    const navFix = state.steps['navfix-result'] as { nav: string; epochId: number; fromBlock: number; toBlock: number; backingPerPot: string } | undefined;
    add('a NAV snapshot proposed by the operator and confirmed by the Safe', navs.some(f => state.confirmed[f]) || navFix !== undefined,
      navFix ? `epoch ${navFix.epochId}, blocks ${navFix.fromBlock}-${navFix.toBlock}, b = ${navFix.backingPerPot}, on the corrected registry ${navFix.nav}` : `${navs.filter(f => state.confirmed[f]).length} confirmed of ${navs.length}`);
    const epochRecords = existsSync(path.join(outDir, 'operator-state', 'epochs')) ? readdirSync(path.join(outDir, 'operator-state', 'epochs')).filter(f => /^epoch-\d+\.json$/.test(f)).map(f => JSON.parse(readFileSync(path.join(outDir, 'operator-state', 'epochs', f), 'utf8')) as { epochId: number; status: string }) : [];
    const published = epochRecords.filter(r => r.status === 'published');
    add('epoch reward roots built on the 50/25/25 split, proposed, published and confirmed by the Safe', published.length > 0 && safeFiles(path.join(outDir, 'operator-state')).filter(f => f.startsWith('epochs')).every(f => state.confirmed[f]), `epochs ${epochRecords.map(r => `${r.epochId}:${r.status}`).join(', ')}`);
    const polClaims = Object.keys(state.claims).filter(k => k.startsWith('pol:'));
    const tranches = new Set(polClaims.map(k => k.split(':')[2]));
    add('wallets claimed every tranche of their rewards as each opened', tranches.size === 3, `${polClaims.length} claims across tranches ${[...tranches].sort().join(', ')}`);
    const partnerClaims = Object.keys(state.claims).filter(k => k.startsWith('partner:'));
    add('a partner distribution settled, built, proposed, funded, confirmed and claimed by both Houses', partnerClaims.length >= 2, `${partnerClaims.length} claims`);
    const burned = await pub.readContract({ address: E.buyback, abi: artifacts.abi('BuybackExecutor'), functionName: 'burnedTotal' }) as bigint;
    add('the operator reported the traded volume and bought POT back on SwapRouter02, burning it', burned > BigInt(0), `${burned} POT atoms burned`);
    return checks;
  }

  // The NAV registry deployed above compares a snapshot's range with `block.number`, which this chain reports as
  // the parent chain's, and refuses every real range. This deploys the corrected registry (it reads ArbSys), has
  // the Safe grant its roles through the Timelock, runs the operator's own NAV step against it and confirms the
  // snapshot through the Safe: the fix, shown on the chain that exposed the defect. It uses a rehearsal key of its
  // own for publishing and relaying, so it never races the running operator or keeper for a nonce.
  if (command === 'nav-fix') {
    const fixedDir = flag('artifacts');
    if (!fixedDir) throw new Error('--artifacts <dir> must hold the corrected NAVRegistry build');
    const fixed = loadArtifacts(fixedDir);
    const E = planOf().addresses;
    const key = strategist;
    const own: Proposer = { kind: 'safe-owners', owners, relayer: key };
    await step('navfix-fund', async () => {
      const target = BigInt(120_000_000_000_000);
      const has = await balance(key.address);
      if (has < target) await receipt(await walletOf(deployer).sendTransaction({ account: deployer, chain, to: key.address, value: target - has }), 'fund');
      return { key: key.address };
    });
    const deployed = await step('navfix-deploy', async () => {
      const hash = await walletOf(key).deployContract({ abi: fixed.abi('NAVRegistry'), bytecode: fixed.bytecode('NAVRegistry'), args: [E.timelock, GUARDIAN, BigInt(300)], account: key, chain });
      const r = await receipt(hash, 'deploy the corrected NAVRegistry');
      say(`deployed the corrected NAVRegistry at ${r.contractAddress} (gas ${r.gasUsed})`);
      return { nav: r.contractAddress!.toLowerCase(), hash };
    });
    const nav = deployed.nav as Address;
    await step('navfix-roles', async () => {
      const batch = callsBatch([
        { target: 'nav', to: nav, artifact: 'NAVRegistry', functionName: 'grantRole', args: [roleId('PUBLISHER_ROLE'), key.address.toLowerCase()] },
        { target: 'nav', to: nav, artifact: 'NAVRegistry', functionName: 'grantRole', args: [roleId('CONFIRMER_ROLE'), SAFE] },
      ], h('testnet corrected NAV registry roles'), fixed.abi);
      const { readyAt } = await scheduleOperation(connection, { timelock: E.timelock, safe: SAFE, batch, proposer: own, log: say });
      while ((await now()) < readyAt + 2) await sleep(5_000);
      await executeOperation(connection, { timelock: E.timelock, batch, executor: key, log: say });
      return { operationId: batch.operationId };
    });
    // The operator's own NAV step, pointed at the corrected registry by a manifest that differs in that address only.
    const manifestFile = path.join(outDir, 'manifest-navfix.json');
    const base = JSON.parse(readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as { addresses: Record<string, string> };
    writeFileSync(manifestFile, json({ ...base, addresses: { ...base.addresses, nav } }));
    const c = operatorClients(rpcUrl, readManifest(manifestFile), fixedDir);
    const navConfig = (operatorFile().jobs.nav as unknown) as Parameters<typeof navStep>[2];
    const config = { ...navConfig, stateDir: path.join(outDir, 'operator-state-navfix'), firstBlock: Number(state.steps.deploy.firstBlock) };
    for (let i = 0; i < 40 && !state.steps['navfix-proposed']; i++) {
      const r = await navStep(c, key, config);
      say(`nav-fix: ${r.line}`);
      if (r.tx) { state.steps['navfix-proposed'] = { line: r.line, tx: r.tx }; save(); break; }
      await sleep(15_000);
    }
    const files = safeFiles(path.join(outDir, 'operator-state-navfix'));
    for (const file of files) {
      if (state.confirmed[`navfix:${file}`]) continue;
      const doc = JSON.parse(readFileSync(path.join(outDir, 'operator-state-navfix', file), 'utf8')) as { transactions: { to: Address; data: Hex }[] };
      for (;;) {
        try { for (const t of doc.transactions) await pub.call({ account: SAFE, to: t.to, data: t.data }); break; } catch { await sleep(15_000); }
      }
      const hashes: Hex[] = [];
      for (const t of doc.transactions) {
        const hash = await safeCall(connection, { safe: SAFE, to: t.to, data: t.data, owners, relayer: key });
        hashes.push(hash);
      }
      state.confirmed[`navfix:${file}`] = hashes;
      save();
      say(`the Safe (3 of 5) confirmed ${file} on the corrected registry: ${hashes.join(', ')}`);
    }
    const valid = await fresh(blockNumber => pub.readContract({ address: nav, abi: fixed.abi('NAVRegistry'), functionName: 'latestValid', args: [BigInt(86_400)], blockNumber })) as { epochId: bigint; fromBlock: bigint; toBlock: bigint; backingPerPot: bigint };
    state.steps['navfix-result'] = { nav, epochId: Number(valid.epochId), fromBlock: Number(valid.fromBlock), toBlock: Number(valid.toBlock), backingPerPot: valid.backingPerPot.toString(), at: new Date().toISOString() };
    save();
    say(`the corrected NAVRegistry holds a confirmed snapshot of epoch ${valid.epochId}: blocks ${valid.fromBlock} to ${valid.toBlock} of this chain, b = ${valid.backingPerPot}`);
    return;
  }

  if (command === 'report') {
    const E = planOf().addresses;
    const checks = await evaluate(E);
    writeFileSync(path.join(outDir, 'checks.json'), json(checks));
    for (const c of checks) say(`${c.ok ? 'ok  ' : 'open'} ${c.check}: ${c.detail}`);
    say(`${checks.filter(c => c.ok).length} of ${checks.length} checks passed; the deployer holds ${Number(await balance(deployer.address)) / 1e18} ETH`);
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
