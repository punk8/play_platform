import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, encodePacked, http, keccak256, parseAbi, stringToHex, type Abi, type Account, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { buildPlan, roleId } from '../tests/platform-rehearsal/deploy/plan';
import { buildProposal, deploymentFacts } from '../tests/platform-rehearsal/deploy/proposals';
import { callsBatch, type Batch } from '../tests/platform-rehearsal/deploy/timelock';
import { connect, deployAndWire, executeBatch, executeOperation, loadArtifacts, manifest, scheduleBatch, scheduleOperation, verifyDeployment } from '../tests/platform-rehearsal/deploy/chain';
import { cloneUniswapV3, ROBINHOOD_V3 } from '../tests/platform-rehearsal/deploy/uniswap-clone';
import { clients, readManifest } from '../src/adapters/platform-operator/chain';
import { buybackStep, oracleStep, quoteStep, volumeStep } from '../src/adapters/platform-operator/market-chain';
import { navStep } from '../src/adapters/platform-operator/nav-chain';
import { partnerStep } from '../src/adapters/platform-operator/partner-chain';
import { sqrtPriceX96AtTick } from '../src/adapters/platform-operator/v3-math';

// Stages 2 to 5 end to end on a local chain carrying the real Uniswap V3 code of Robinhood Chain mainnet (4663),
// copied onto anvil at its own addresses (anvil cannot fork that chain). The whole platform is deployed from one
// parameter file, wired by one Timelock batch, and every later decision goes through the same proposal builder
// mainnet uses. Then the operator's own jobs run, step by step, against the real pools:
//   the protocol pool created at the frozen price -> oracle checkpoints -> traders -> the period's volume reported
//   -> a buyback on SwapRouter02, burning POT and recording the fee it paid the protocol's position -> a NAV
//   snapshot proposed and confirmed -> a partner distribution settled, built, proposed, funded, published,
//   confirmed and claimed by a House -> thirty days of market -> a bond quoted by the quoter contract, bought,
//   vested and claimed.
// Time moves by `evm_increaseTime`, and after every move the stand-in Chainlink feed answers again, as the real one
// does on its heartbeat. Usage: run-market-rehearsal.ts <out-dir>   (needs anvil and read access to chain 4663)
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const SOURCE_RPC = process.env.MAINNET_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const MNEMONIC = 'test test test test test test test test test test test junk';
const TABLE = JSON.parse(readFileSync(fileURLToPath(new URL('./pot-genesis-table.draft.json', import.meta.url)), 'utf8'));
const E18 = BigInt(10) ** BigInt(18);
const E6 = BigInt(10) ** BigInt(6);
const ETH_USD = BigInt(273068000000);
const accounts = Array.from({ length: 16 }, (_, i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const [deployer, safe, guardian, cashAllocator, publisher, buybackKey, volumeKey, playPrice, strategist, outsider, lp, trader, sale, owner1, owner2, bondBuyer] = accounts;
const h = (text: string) => keccak256(stringToHex(text));

async function main(): Promise<void> {
  const outDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), `market-rehearsal-${Date.now()}`));
  const stateDir = path.join(outDir, 'operator-state');
  mkdirSync(stateDir, { recursive: true });
  const lines: string[] = [];
  const say = (line: string) => { const stamped = `${new Date().toISOString()} ${line}`; lines.push(stamped); process.stderr.write(`${stamped}\n`); };
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => { checks.push({ check: name, ok, detail }); say(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`); };

  const port = 23000 + Math.floor(Math.random() * 9000);
  const anvil = spawn(path.join(os.homedir(), '.local/foundry-v1.8.1/bin/anvil'), ['--port', String(port), '--silent', '--accounts', '16', '--balance', '100000'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const raw = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const body = await response.json() as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  };
  try {
    for (let i = 0; i < 100; i++) { try { await raw('eth_chainId'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
    await cloneUniswapV3(SOURCE_RPC, rpcUrl);
    say('Uniswap V3 of chain 4663 copied onto the local chain: factory, position manager, SwapRouter02, WETH');
    const connection = connect(rpcUrl, 31337);
    const { pub, chain } = connection;
    const artifacts = loadArtifacts(OUT);
    const walletOf = (account: Account) => createWalletClient({ account, chain, transport: http(rpcUrl) });
    const tx = async (account: Account, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], value?: bigint): Promise<Hex> => {
      const hash = await walletOf(account).writeContract({ address: to, abi, functionName, args: args as unknown[], account, chain, ...(value ? { value } : {}) });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`${functionName} on ${to} reverted`);
      return hash;
    };
    const deploy = async (account: Account, artifact: string, args: readonly unknown[]): Promise<Address> => {
      const hash = await walletOf(account).deployContract({ abi: artifacts.abi(artifact), bytecode: artifacts.bytecode(artifact), args: args as unknown[], account, chain });
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress!.toLowerCase() as Address;
    };
    const now = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
    const erc20 = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function totalSupply() view returns (uint256)']);
    const wethAbi = parseAbi(['function deposit() payable', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
    const routerAbi = parseAbi(['function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256)']);
    const npmAbi = parseAbi(['function createAndInitializePoolIfNecessary(address,address,uint24,uint160) payable returns (address)', 'function mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256)) payable returns (uint256,uint128,uint256,uint256)']);
    const WETH = ROBINHOOD_V3.weth;

    // ---- the outside world: a settlement asset, its WETH pool, and the ETH/USD feed. ----
    const usdg = await deploy(outsider, 'MockERC20', ['Global Dollar', 'USDG', 6]);
    const feed = await deploy(outsider, 'MockChainlinkFeed', [8, ETH_USD]);
    const feedAbi = artifacts.abi('MockChainlinkFeed');
    const answer = async () => tx(outsider, feed, feedAbi, 'set', [ETH_USD, BigInt(await now())]);
    const jump = async (seconds: number) => { await raw('evm_increaseTime', [seconds]); await raw('evm_mine'); await answer(); };
    await tx(lp, WETH, wethAbi, 'deposit', [], BigInt(1_000) * E18);
    await tx(outsider, usdg, erc20, 'mint', [lp.address, BigInt(3_000_000) * E6]);
    {
      const [t0, t1] = usdg < WETH ? [usdg, WETH] : [WETH, usdg];
      // 2,730.68 USDG per WETH: tick -197,188 with WETH as token0 (chain 4663's own USDG/WETH pools sit there).
      const tick = t0 === WETH ? -197_188 : 197_188;
      await tx(lp, ROBINHOOD_V3.positionManager, npmAbi, 'createAndInitializePoolIfNecessary', [t0, t1, 100, sqrtPriceX96AtTick(tick)]);
      await tx(lp, WETH, wethAbi, 'approve', [ROBINHOOD_V3.positionManager, BigInt(2) ** BigInt(255)]);
      await tx(lp, usdg, erc20, 'approve', [ROBINHOOD_V3.positionManager, BigInt(2) ** BigInt(255)]);
      const [a0, a1] = t0 === WETH ? [BigInt(500) * E18, BigInt(1_365_340) * E6] : [BigInt(1_365_340) * E6, BigInt(500) * E18];
      await tx(lp, ROBINHOOD_V3.positionManager, npmAbi, 'mint', [[t0, t1, 100, -887_272, 887_272, a0, a1, BigInt(0), BigInt(0), lp.address, BigInt(2) ** BigInt(40)]]);
    }
    say('USDG/WETH 0.01% pool created on the real factory and seeded with 500 WETH and 1.37 M USDG');

    // ---- the platform: every stage from one file, one Timelock batch. ----
    const start = await now();
    const supply = BigInt(4_020_000) * E18;
    const params = {
      schemaVersion: 1, label: 'market rehearsal (local chain with the real Uniswap V3 code of chain 4663)', network: { chainId: 31337 },
      stages: ['dailypot', 'k1', 'k2', 'k3', 'k4', 'k5'],
      governance: { safe: safe.address, timelock: { deploy: true, address: null, minDelaySeconds: 120, executorsOpen: true }, guardian: guardian.address, cashAllocator: cashAllocator.address },
      operators: { publisher: publisher.address, buybackExecutor: buybackKey.address, volumeReporter: volumeKey.address, playPrice: playPrice.address, strategist: strategist.address },
      assets: { unit: { address: usdg, decimals: 6, symbol: 'USDG' }, weth: WETH, positionManager: ROBINHOOD_V3.positionManager },
      venues: {
        factory: ROBINHOOD_V3.factory, router: ROBINHOOD_V3.router, potPoolFee: 3000, cashWethFee: 100, ethUsdFeed: feed, unitUsdFeed: 'none', sequencerFeed: 'none',
        sequencerGraceSeconds: 0, maxFeedAgeSeconds: 90_000, checkpointSpacingSeconds: 3600,
        buyback: { twapWindowSeconds: 1800, maxSpotDeviationBps: 300, depthBandBps: 200 },
        bonds: { windowSeconds: 30 * 86400, validitySeconds: 3600, minDepth: (BigInt(1_000) * E6).toString(), depthBandBps: 200 },
      },
      calendar: { t0: start - 60, epochLengthSeconds: 86400, seasonEpochs: 3 },
      dailypot: {
        t0: start - 86400 + 3600, marginRounds: 1, community: guardian.address, channel: cashAllocator.address,
        registration: { agreementHash: h('dailypot agreement'), revenueScopeHash: h('dailypot revenue scope'), contributionRateBps: 1500, termEnd: start + 3 * 365 * 86400, settlementPolicy: 0 },
      },
      play: { name: 'Dailypot Play', symbol: 'PLAY', lines: [{ label: 'season-rewards', to: { ref: 'playSeason' }, amount: (supply * BigInt(52) / BigInt(100)).toString() }, { label: 'everything-else', to: outsider.address, amount: (supply - supply * BigInt(52) / BigInt(100)).toString() }], stablecoinUnit: '1000000', playUnit: E18.toString(), priceScale: E18.toString() },
      pot: { genesisTable: TABLE, teamBeneficiary: outsider.address, ecosystemBeneficiary: guardian.address },
      rewards: { challengePeriodSeconds: 600 },
      houses: { charterName: 'Playpot House Charter', charterSymbol: 'CHARTER', rightsManifestHash: h('rights manifest') },
      seats: { potPerSeat: (BigInt(1_000) * E18).toString(), seatCap: 5000, minLockSeconds: 180 * 86400, exitCooldownSeconds: 30 * 86400 },
      partner: { reviewPeriodSeconds: 600 },
      nav: { challengePeriodSeconds: 600 },
    };
    const plan = buildPlan({ params, deployer: deployer.address, startNonce: await pub.getTransactionCount({ address: deployer.address }) });
    const stateFile = path.join(outDir, 'deploy-state.json');
    const state = await deployAndWire(plan, { connection, account: deployer, artifacts, stateFile, log: say });
    await scheduleBatch(plan, { connection, artifacts, proposer: { kind: 'eoa', account: safe }, stateFile, log: say });
    await jump(121);
    await executeBatch(plan, { connection, artifacts, executor: outsider, stateFile, log: say });
    const verification = await verifyDeployment(plan, { connection, artifacts, fromBlock: state.firstBlock! });
    check('the whole platform deploys on the real venue and verifies', verification.every(c => c.ok), `${verification.filter(c => c.ok).length}/${verification.length}`);
    const deployed = manifest(plan, state, verification);
    const manifestFile = path.join(outDir, 'manifest.json');
    writeFileSync(manifestFile, `${JSON.stringify(deployed, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
    const A = plan.addresses;
    const abi = (artifact: string) => artifacts.abi(artifact);

    // ---- decisions, each through the Timelock as on mainnet. ----
    const decide = async (items: readonly (readonly [string, Record<string, unknown>])[], extra: readonly Batch[] = []) => {
      const batches: Batch[] = [...extra];
      for (const [action, input] of items) {
        const proposal = buildProposal(action, A, input, deploymentFacts(plan));
        batches.push(callsBatch(proposal.calls, proposal.salt, artifacts.abi));
      }
      for (const batch of batches) await scheduleOperation(connection, { timelock: A.timelock, safe: A.safe, batch, proposer: { kind: 'eoa', account: safe } });
      await jump(121);
      for (const batch of batches) await executeOperation(connection, { timelock: A.timelock, batch, executor: outsider });
    };
    // Rehearsal only: a key that registers Houses and issues seats directly, standing in for the founding sale that
    // the stage-2 rehearsals already ran end to end. It is granted through the Timelock like any role.
    const saleRoles = callsBatch([
      { target: 'seats', to: A.seats, artifact: 'SeatController', functionName: 'grantRole', args: [roleId('SALE_ROLE'), sale.address.toLowerCase()] },
      { target: 'houses', to: A.houses, artifact: 'HouseRegistry', functionName: 'grantRole', args: [roleId('REGISTRAR_ROLE'), sale.address.toLowerCase()] },
    ], h('rehearsal sale stand-in'), artifacts.abi);
    await decide([
      ['forward-genesis-lines', {}],
      ['set-cash-budget', { asset: usdg, amount: (BigInt(100_000) * E6).toString() }],
      ['set-buyback-limits', { maxBatch: (BigInt(5_000) * E6).toString(), minDepth: (BigInt(1_000) * E6).toString(), maxSlippageBps: 500, maxParticipationBps: 1000, maxPriceAge: 90_000 }],
      ['set-period-policy', { periodId: 1, buybackBudget: (BigInt(20_000) * E6).toString(), partnerBudget: (BigInt(5_000) * E6).toString(), carryOverBps: 5000 }],
      ['set-issuance-limits', { monthlyCapBps: 200, referenceMultipleBps: 13000, floorMultipleBps: 11500, maxDiscountBps: 800, minObservationWindow: 30 * 86400, navMaxAge: String(45 * 86400) }],
      ['initialise-guard', { guard: '1000' }],
    ], [saleRoles]);
    say('decided: genesis lines forwarded, cash budget, buyback limits, period policy, issuance limits and guard');

    // ---- the protocol pool: POT at 0.0001 WETH, from the POL line and 50 WETH. ----
    await tx(outsider, usdg, erc20, 'mint', [A.treasury, BigInt(100_000) * E6]);
    await tx(lp, WETH, wethAbi, 'transfer', [A.marketVault, BigInt(50) * E18]);
    const potIs0 = A.pot < WETH;
    const potTick = potIs0 ? -92_108 : 92_108;
    const price = sqrtPriceX96AtTick(potTick);
    const potLine = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'balanceOf', args: [A.marketVault] });
    const [token0, token1] = potIs0 ? [A.pot, WETH] : [WETH, A.pot];
    const [amount0, amount1] = potIs0 ? [potLine, BigInt(50) * E18] : [BigInt(50) * E18, potLine];
    await decide([
      ['freeze-pool-terms', {
        token0, token1, fee: 3000, tickLower: -887_220, tickUpper: 887_220, amount0: amount0.toString(), amount1: amount1.toString(),
        amount0Min: (amount0 * BigInt(95) / BigInt(100)).toString(), amount1Min: (amount1 * BigInt(95) / BigInt(100)).toString(),
        sqrtPriceX96: price.toString(), sqrtPriceMinX96: (price * BigInt(99) / BigInt(100)).toString(), sqrtPriceMaxX96: (price * BigInt(101) / BigInt(100)).toString(),
        observationCardinalityNext: 100, termsHash: h('rehearsal pool terms'),
      }],
    ]);
    await decide([
      ['open-initial-position', { deadline: (await now()) + 3600 }],
      ['open-period', { periodId: 1, surplus: (BigInt(100_000) * E6).toString(), approvedCosts: '0', lossToRecover: '0', cashFloor: '0', evidenceHash: h('period 1 books') }],
    ]);
    const pool = await pub.readContract({ address: A.polManager, abi: abi('POLManager'), functionName: 'pool' }) as Address;
    const slot0 = await pub.readContract({ address: pool, abi: parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)']), functionName: 'slot0' });
    check('the protocol pool was created on the real factory at the frozen price', slot0[0] === price && pool !== '0x0000000000000000000000000000000000000000', `pool ${pool} at tick ${slot0[1]}`);

    // ---- the allocator funds the executor and the partner reserve out of the budget. ----
    const version = async () => pub.readContract({ address: A.controller, abi: abi('CapitalAllocationController'), functionName: 'ledgerVersion' }) as Promise<bigint>;
    await tx(cashAllocator, A.controller, abi('CapitalAllocationController'), 'commitCash', [usdg, h('buyback period 1'), A.buyback, BigInt(20_000) * E6, await version()]);
    await tx(cashAllocator, A.controller, abi('CapitalAllocationController'), 'commitCash', [usdg, h('partner period 1'), A.partnerReserve, BigInt(5_000) * E6, await version()]);

    // ---- the operator, from here, with a trader in the market. ----
    const c = clients(rpcUrl, readManifest(manifestFile), OUT);
    const r1 = await oracleStep(c, outsider);
    check('the operator records the first price checkpoint', Boolean(r1.tx), r1.line);
    await tx(trader, WETH, wethAbi, 'deposit', [], BigInt(20) * E18);
    await tx(trader, WETH, wethAbi, 'approve', [ROBINHOOD_V3.router, BigInt(2) ** BigInt(255)]);
    await tx(trader, A.pot, erc20, 'approve', [ROBINHOOD_V3.router, BigInt(2) ** BigInt(255)]);
    for (let i = 0; i < 5; i++) {
      const bought = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'balanceOf', args: [trader.address] });
      await tx(trader, ROBINHOOD_V3.router, routerAbi, 'exactInput', [{ path: encodePacked(['address', 'uint24', 'address'], [WETH, 3000, A.pot]), recipient: trader.address, amountIn: E18, amountOutMinimum: BigInt(1) }]);
      const got = (await pub.readContract({ address: A.pot, abi: erc20, functionName: 'balanceOf', args: [trader.address] })) - bought;
      await tx(trader, ROBINHOOD_V3.router, routerAbi, 'exactInput', [{ path: encodePacked(['address', 'uint24', 'address'], [A.pot, 3000, WETH]), recipient: trader.address, amountIn: got, amountOutMinimum: BigInt(1) }]);
    }
    say('a trader bought and sold POT for 1 WETH, five times each way, through SwapRouter02');
    await jump(1800);
    const firstBlock = readManifest(manifestFile).firstBlock ?? 0;
    const v = await volumeStep(c, volumeKey, { logChunk: 10_000, maxBlocksPerStep: 1_000_000, minReportIntervalSeconds: 0, firstBlock, stateDir });
    const volume = await pub.readContract({ address: A.buybackVenue, abi: abi('UniswapV3BuybackVenue'), functionName: 'volumeOf', args: [BigInt(1)] }) as { volume: bigint };
    check('the operator reports the period’s traded volume from the pool’s swap events', Boolean(v.tx) && volume.volume > BigInt(20_000) * E6, `${v.line}; ${volume.volume / E6} USDG`);

    const supplyBefore = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'totalSupply' });
    const b = await buybackStep(c, buybackKey, [{ destination: 'Burn', maxSpendAtoms: (BigInt(2_000) * E6).toString(), minIntervalSeconds: 0, slippageBps: 500 }], stateDir);
    const burned = await pub.readContract({ address: A.buyback, abi: abi('BuybackExecutor'), functionName: 'burnedTotal' }) as bigint;
    const rebate = await pub.readContract({ address: A.buyback, abi: abi('BuybackExecutor'), functionName: 'internalFeeRebateTotal' }) as bigint;
    const supplyAfter = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'totalSupply' });
    check('the operator buys POT back on SwapRouter02 and burns it', Boolean(b.tx) && burned > BigInt(0) && supplyBefore - supplyAfter === burned, `${b.line}; burned ${burned / E18} POT`);
    check('the buyback records the fee it paid the protocol’s own position, to be removed from revenue', rebate > BigInt(0), `${rebate} USDG atoms`);

    // ---- Houses with seats, earning seat power in epoch 1. ----
    const seats = abi('SeatController');
    await tx(sale, A.seats, seats, 'reserveSeats', [BigInt(3)]);
    await tx(sale, A.seats, seats, 'commitSeats', [BigInt(3)]);
    await tx(sale, A.houses, abi('HouseRegistry'), 'register', [owner1.address, true]);
    await tx(sale, A.houses, abi('HouseRegistry'), 'register', [owner2.address, true]);
    const activateAt = BigInt((await now()) + 60);
    await tx(sale, A.seats, seats, 'createPosition', [BigInt(1), BigInt(2), activateAt]);
    await tx(sale, A.seats, seats, 'createPosition', [BigInt(2), BigInt(1), activateAt]);
    await jump(61);
    await tx(outsider, A.seats, seats, 'activate', [BigInt(1)]);
    await tx(outsider, A.seats, seats, 'activate', [BigInt(2)]);
    say('two Houses hold 2 and 1 seats, active in epoch 1');

    // ---- epoch 1 closes: the NAV snapshot, and the partner distribution. ----
    const epochEnd1 = Number(await pub.readContract({ address: A.epochs, abi: abi('EpochManager'), functionName: 'epochEnd', args: [BigInt(1)] }));
    await jump(epochEnd1 - (await now()) + 120);
    await oracleStep(c, outsider);
    const navConfig = {
      algorithmVersion: 'nav-simplified-v1', holders: ['treasury', 'buyback', 'marketVault', 'partnerReserve'],
      assets: [{ address: usdg, symbol: 'USDG', decimals: 6, price: 'unit' as const }, { address: WETH, symbol: 'WETH', decimals: 18, price: 'weth' as const }],
      includePol: true, strategies: [], liabilities: [], graceSeconds: 60, stateDir, firstBlock,
    };
    const n1 = await navStep(c, publisher, navConfig);
    check('the operator proposes the NAV snapshot of epoch 1, read at its last block', Boolean(n1.tx), n1.line);
    const confirmNav = async (epochId: number) => {
      const file = JSON.parse(readFileSync(path.join(stateDir, 'nav', `nav-epoch-${String(epochId).padStart(5, '0')}-confirm.safe.json`), 'utf8')) as { transactions: { to: Address; data: Hex }[] };
      for (const t of file.transactions) await pub.waitForTransactionReceipt({ hash: await walletOf(safe).sendTransaction({ account: safe, chain, to: t.to, data: t.data }) });
    };
    await jump(601);
    await confirmNav(1);
    const nav1 = await pub.readContract({ address: A.nav, abi: abi('NAVRegistry'), functionName: 'latestValid', args: [BigInt(86400)] }) as { backingPerPot: bigint; epochId: bigint };
    check('the Safe confirms it from the file the operator wrote, and it is the valid backing', nav1.epochId === BigInt(1) && nav1.backingPerPot > BigInt(0), `b = ${nav1.backingPerPot} USDG atoms per POT`);

    const partnerFile = path.join(outDir, 'partner-allocations.json');
    const partnerConfig = { assets: [usdg], scheduleId: 1, tranchesBps: [10_000], calculationVersion: 'partner-engine-v1', rightsVersion: 'house-rights-v1', graceSeconds: 60, publish: { kind: 'file' as const, path: partnerFile }, stateDir };
    const partnerLines: string[] = [];
    for (let i = 0; i < 8; i++) {
      const step = await partnerStep(c, { publisher, anyone: outsider }, partnerConfig);
      partnerLines.push(step.line);
      if (/claims published/.test(step.line) || /is done/.test(step.line)) break;
    }
    check('the operator settles seat power, builds, proposes, funds and publishes the partner root', partnerLines.some(l => /claims published/.test(l)), partnerLines.join(' | '));
    await jump(601);
    const partnerConfirm = JSON.parse(readFileSync(path.join(stateDir, 'partner', 'epoch-00001-confirm.safe.json'), 'utf8')) as { transactions: { to: Address; data: Hex }[] };
    for (const t of partnerConfirm.transactions) await pub.waitForTransactionReceipt({ hash: await walletOf(safe).sendTransaction({ account: safe, chain, to: t.to, data: t.data }) });
    const claims = (JSON.parse(readFileSync(partnerFile, 'utf8')) as { allocations: { rootId: number; allocationId: number; houseId: number; asset: Address; amount: string; trancheId: number; beneficiary: string; proof: Hex[] }[] }).allocations;
    const mine = claims.find(a => a.beneficiary === owner1.address.toLowerCase())!;
    const theirs = claims.find(a => a.beneficiary === owner2.address.toLowerCase())!;
    const before1 = await pub.readContract({ address: usdg, abi: erc20, functionName: 'balanceOf', args: [owner1.address] });
    await tx(owner1, A.partnerDistributor, abi('PartnerDistributor'), 'claim', [BigInt(mine.rootId), BigInt(mine.allocationId), BigInt(mine.houseId), mine.asset, BigInt(mine.amount), BigInt(mine.trancheId), mine.proof]);
    const got1 = (await pub.readContract({ address: usdg, abi: erc20, functionName: 'balanceOf', args: [owner1.address] })) - before1;
    check('a House claims its share with the proof the operator published: two seats earn twice one', got1 === BigInt(mine.amount) && BigInt(mine.amount) > BigInt(theirs.amount) * BigInt(19) / BigInt(10), `${got1} vs ${theirs.amount} USDG atoms`);

    // ---- thirty days of market, then a bond. ----
    for (let day = 0; day < 31; day += 5) {
      await jump(5 * 86400);
      await oracleStep(c, outsider);
    }
    const n2 = await navStep(c, publisher, navConfig);
    await jump(601);
    const latestEpoch = Number((await pub.readContract({ address: A.epochs, abi: abi('EpochManager'), functionName: 'currentEpoch' })) as bigint) - 1;
    await confirmNav(latestEpoch);
    check('a fresh NAV snapshot a month later', Boolean(n2.tx), n2.line);
    const opensAt = BigInt(await now());
    await pub.waitForTransactionReceipt({
      hash: await walletOf(safe).writeContract({ address: A.bonds, abi: abi('BondDepository'), functionName: 'openProgram', args: [WETH, 18, 500, BigInt(7 * 86400), BigInt(100_000) * E18, opensAt, opensAt + BigInt(30 * 86400)], account: safe, chain }),
    });
    const q = await quoteStep(c, outsider, { refreshBeforeSeconds: 600, leadSeconds: 0 });
    const quote = await pub.readContract({ address: A.bonds, abi: abi('BondDepository'), functionName: 'quoteOf', args: [BigInt(1)] }) as { referencePrice: bigint; observationWindow: bigint; evidenceHash: Hex };
    check('the quoter publishes a thirty-day quote from the oracle and nothing else', Boolean(q.tx) && quote.observationWindow >= BigInt(30 * 86400), `${q.line}; reference ${quote.referencePrice} USDG atoms per POT over ${quote.observationWindow}s`);
    await tx(bondBuyer, WETH, wethAbi, 'deposit', [], E18);
    await tx(bondBuyer, WETH, wethAbi, 'approve', [A.bonds, E18]);
    await tx(bondBuyer, A.bonds, abi('BondDepository'), 'purchase', [BigInt(1), E18, BigInt(1)]);
    const position = await pub.readContract({ address: A.bonds, abi: abi('BondDepository'), functionName: 'positionOf', args: [BigInt(1)] }) as { potCommitted: bigint };
    const balanceBefore = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'balanceOf', args: [bondBuyer.address] });
    check('one WETH buys a vesting POT commitment, and a commitment is not a balance', position.potCommitted > BigInt(0) && balanceBefore === BigInt(0), `${position.potCommitted / E18} POT committed`);
    await jump(7 * 86400 + 1);
    await tx(outsider, A.bonds, abi('BondDepository'), 'claim', [BigInt(1)]);
    const balanceAfter = await pub.readContract({ address: A.pot, abi: erc20, functionName: 'balanceOf', args: [bondBuyer.address] });
    check('after vesting anyone can push it to its owner, minted through the single mint entrance', balanceAfter === position.potCommitted, `${balanceAfter / E18} POT`);
  } finally {
    anvil.kill();
    writeFileSync(path.join(outDir, 'run.log'), `${lines.join('\n')}\n`);
    writeFileSync(path.join(outDir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
    const failed = checks.filter(item => !item.ok);
    process.stderr.write(`${checks.length - failed.length} of ${checks.length} checks passed\n`);
    if (failed.length > 0 || checks.length === 0) process.exitCode = 1;
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
