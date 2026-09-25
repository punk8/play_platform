/**
 * Stage-3 completion: one buyback period on the public Robinhood testnet.
 *
 * K3-7 passed 23 of 23 checks and recorded that stage 3 was not complete because K3-2 did not exist. It exists
 * now, but every one of its 22 tests ran on a local chain. This runs one period end to end against the **live
 * `$POT`** — the same token the founding sale settled into — so the rule that matters most is proved where it
 * cannot be undone: a burn lowers the supply **and** the issuance ceiling, and does not reopen mint space.
 *
 * Stand-ins, said plainly: the **venue**, because there is no `$POT` market on this chain; the **reward
 * reserve**, because no earlier run deployed one; and the **budget ledger** the partner purchase is counted in
 * (V0.4 p20), with its own calendar and vault, for the same reason. The token, its ceiling, the liquidity vault
 * and the partner reserve are live.
 *
 * Resumable: the state file is written after every phase and a completed phase is skipped on a restart.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, http,
  type Abi, type Address, type Chain, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readTestnetEnv } from './testnet';

/** The live ledger this run binds to. `$POT` and the epoch calendar come from card 17 and K2-8; the liquidity
 * vault from K2-8; the partner reserve and the operating asset from K3-7. */
export const LIVE_LEDGER = Object.freeze({
  pot: '0xF8F9FC11A809Eb9D00D94288eCF15197053E2517' as Address,
  marketVault: '0x8b8e60f93a0adbd6bddd9917f16d73ab1ee1795c' as Address,
  partnerReserve: '0xdFFB3a4D693c77163Ff0c14a37702C263eF106f0' as Address,
  operatingAsset: '0xae2fd221b9edcea4424a5fd8b0a47df221abe0c0' as Address,
});

const CASH = BigInt(10) ** BigInt(6); // the operating asset's unit, six decimals
const POT_UNIT = BigInt(10) ** BigInt(18);

export const BUYBACK_TESTNET_PARAMETERS = Object.freeze({
  /** The period's own books, in whole units of the operating asset. D-K6 is undecided, so these are inputs. */
  surplus: (BigInt(1_000) * CASH).toString(),
  approvedCosts: (BigInt(200) * CASH).toString(),
  lossToRecover: (BigInt(100) * CASH).toString(),
  cashFloor: (BigInt(300) * CASH).toString(),
  /** 1,000 − 200 − 100 − 300 = 400 available; the policy asks for 300 + 50. */
  buybackBudget: (BigInt(300) * CASH).toString(),
  partnerBudget: (BigInt(50) * CASH).toString(),
  carryOverBps: 5_000,
  /** Half a unit of the operating asset per whole `$POT`. */
  price: (BigInt(500_000)).toString(),
  maxBatch: (BigInt(100) * CASH).toString(),
  minDepth: (BigInt(1) * CASH).toString(),
  maxSlippageBps: 200,
  maxParticipationBps: 1_000,
  maxPriceAge: 600,
  /** The budget ledger's monthly cap: 2% of the live token's complete supply, far above one partner purchase. */
  monthlyCapBps: 200,
  /** Four trades of 50 units each: burn, restock, liquidity, partner. */
  tradeSize: (BigInt(50) * CASH).toString(),
  gasFloorWei: '30000000000000',
});

type Tx = Readonly<{ label: string; hash: Hex; block: number; gasUsed: string }>;
type Check = { check: string; ok: boolean; detail: string };

export type BuybackTestnetState = {
  version: 1;
  mode: 'public-testnet';
  executionKind: 'stage-3-completion-buyback';
  startedAt: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  parameters: typeof BUYBACK_TESTNET_PARAMETERS;
  ledger: typeof LIVE_LEDGER;
  accounts: Record<string, string>;
  addresses: Partial<Record<string, Address>>;
  facts: Record<string, string>;
  phases: Record<string, boolean>;
  txs: Tx[];
  checks: Check[];
  status: 'running' | 'passed' | 'failed';
  failures: string[];
  log: string[];
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function loadArtifact(dir: string, file: string, name = file): Readonly<{ abi: Abi; bytecode: Hex }> {
  const json = JSON.parse(readFileSync(`${dir}/${file}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2)}\n`;
}

function revertName(error: unknown): string | null {
  if (error instanceof BaseError) {
    const revert = error.walk(candidate => candidate instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? null;
  }
  return null;
}

/** The four destinations, in the enum's own order. */
const DESTINATION = { burn: 0, restock: 1, liquidity: 2, partner: 3 } as const;

export async function runBuybackTestnet(
  options: Readonly<{ envFile: string; outDir: string; log?: (line: string) => void }>,
): Promise<BuybackTestnetState> {
  const env = readTestnetEnv(options.envFile);
  const P = BUYBACK_TESTNET_PARAMETERS;
  const artifactsDir = fileURLToPath(new URL('../../../x402/out', import.meta.url));
  mkdirSync(options.outDir, { recursive: true });
  const stateFile = `${options.outDir}/state.json`;
  const say = options.log ?? (() => undefined);

  const chain: Chain = defineChain({
    id: env.chainId,
    name: env.chainId === 46630 ? 'Robinhood Chain Testnet' : `chain ${env.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
    ...(env.explorerUrl ? { blockExplorers: { default: { name: 'explorer', url: env.explorerUrl } } } : {}),
  });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const served = await pub.getChainId();
  if (served !== env.chainId) throw new Error(`The RPC serves chain ${served}, the env file says ${env.chainId}.`);

  const deployer = privateKeyToAccount(env.deployerKey);
  const wallet = createWalletClient({ account: deployer, chain, transport });

  const state: BuybackTestnetState = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, 'utf8')) as BuybackTestnetState)
    : {
      version: 1, mode: 'public-testnet', executionKind: 'stage-3-completion-buyback',
      startedAt: new Date().toISOString(), chainId: env.chainId, rpcUrl: env.rpcUrl, explorerUrl: env.explorerUrl,
      parameters: P, ledger: LIVE_LEDGER, accounts: { deployer: deployer.address },
      addresses: {}, facts: {}, phases: {}, txs: [], checks: [], status: 'running', failures: [], log: [],
    };
  const save = () => writeFileSync(stateFile, serialize(state));
  const log = (line: string) => { const stamped = `${new Date().toISOString()} ${line}`; state.log.push(stamped); say(stamped); save(); };
  const explorer = (hash: Hex) => (env.explorerUrl ? `${env.explorerUrl.replace(/\/$/, '')}/tx/${hash}` : hash);
  const check = (name: string, ok: boolean, detail: string) => {
    state.checks.push({ check: name, ok, detail });
    if (!ok) state.failures.push(`${name}: ${detail}`);
    log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
  };
  const fact = (key: string, value: string) => { state.facts[key] = value; save(); };

  async function receiptOf(hash: Hex) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await pub.waitForTransactionReceipt({ hash, timeout: 180000, pollingInterval: 2000 });
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(5000);
      }
    }
  }
  const abiOf = (file: string, name = file) => loadArtifact(artifactsDir, file, name).abi;
  async function send(label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<Tx> {
    const hash = await wallet.writeContract({ address, abi, functionName, args, account: deployer, chain });
    const receipt = await receiptOf(hash);
    if (receipt.status !== 'success') throw new Error(`${label}: ${functionName} reverted (${explorer(hash)})`);
    const tx: Tx = { label, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
    state.txs.push(tx);
    log(`${label}: ${functionName} in block ${tx.block}, gas ${tx.gasUsed}, ${explorer(hash)}`);
    return tx;
  }
  async function deploy(label: string, file: string, args: readonly unknown[], name = file): Promise<Address> {
    if (state.addresses[label]) { log(`${label}: already at ${state.addresses[label]}, kept`); return state.addresses[label]!; }
    const artifact = loadArtifact(artifactsDir, file, name);
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: deployer, chain });
    const receipt = await receiptOf(hash);
    if (!receipt.contractAddress) throw new Error(`${label}: deployment failed (${explorer(hash)})`);
    state.addresses[label] = receipt.contractAddress;
    state.txs.push({ label: `deploy ${label}`, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() });
    log(`${label}: deployed at ${receipt.contractAddress}, gas ${receipt.gasUsed}, ${explorer(hash)}`);
    return receipt.contractAddress;
  }
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    (await pub.readContract({ address, abi, functionName, args })) as T;
  async function refusalOf(address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<string | null> {
    try {
      await pub.simulateContract({ address, abi, functionName, args, account: deployer });
      return null;
    } catch (error) {
      const name = revertName(error);
      if (name) return name;
      throw error;
    }
  }
  async function phase(name: string, body: () => Promise<void>) {
    if (state.phases[name]) { log(`phase ${name}: already done, skipped`); return; }
    log(`phase ${name}: start`);
    await body();
    state.phases[name] = true;
    log(`phase ${name}: done`);
    save();
  }

  const potAbi = abiOf('POTToken');
  const erc20Abi = abiOf('MockERC20');
  const venueAbi = abiOf('MockBuybackVenue');
  const policyAbi = abiOf('CapitalAllocationPolicy');
  const executorAbi = abiOf('BuybackExecutor');
  const ledgerAbi = abiOf('CapitalAllocationController');
  const epochsAbi = abiOf('EpochManager');
  /** `execute` reserves the budget through the policy and counts a partner purchase in the ledger, so a refusal
   * can come from **any** of the three and the decoder has to know them all. Without the policy's errors here, the
   * policy's own `OverBudget` arrives as an undecodable selector and the run reports a harness gap as if it were a
   * contract failure. */
  const refusalAbi = [...executorAbi, ...policyAbi, ...ledgerAbi] as Abi;

  const balanceOf = (token: Address, who: Address) => read<bigint>(token, erc20Abi, 'balanceOf', [who]);

  try {
    // ================= 0. the live ledger =================
    await phase('preflight', async () => {
      for (const [name, address] of Object.entries(LIVE_LEDGER)) {
        const code = await pub.getBytecode({ address });
        if (!code || code === '0x') throw new Error(`${name} has no code at ${address}`);
      }
      const controller = await read<Address>(LIVE_LEDGER.pot, potAbi, 'issuanceController');
      check('the live $POT has no issuance controller, so no mint exists to begin with',
        controller === '0x0000000000000000000000000000000000000000', controller);

      const supply = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'totalSupply');
      const ceiling = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'maxSupplyEffective');
      const complete = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'completeSupply');
      fact('supplyBefore', supply.toString());
      fact('ceilingBefore', ceiling.toString());
      fact('headroomBefore', (ceiling - complete).toString());
      check('and it is the token the founding sale settled into', supply > BigInt(0) && ceiling >= supply,
        `supply ${supply}, ceiling ${ceiling}`);

      const held = await balanceOf(LIVE_LEDGER.pot, deployer.address);
      check('the deployer holds enough $POT to stock a venue', held > BigInt(1_000) * POT_UNIT, `${held} atoms`);
      const gas = await pub.getBalance({ address: deployer.address });
      check('the deployer can pay for the run', gas > BigInt(P.gasFloorWei) * BigInt(20), `${gas} wei`);
    });

    // ================= 1. deploy what this chain does not have =================
    await phase('deploy', async () => {
      const venue = await deploy('venue', 'MockBuybackVenue', [LIVE_LEDGER.operatingAsset, LIVE_LEDGER.pot]);
      const rewardReserve = await deploy('rewardReserve', 'RewardReserve',
        [deployer.address, LIVE_LEDGER.pot, deployer.address]);
      const policy = await deploy('policy', 'CapitalAllocationPolicy', [deployer.address]);
      // A partner purchase is counted against the month's reward cap in the ledger (V0.4 p20). The ledger's
      // calendar begins an hour back, so the whole run falls in month 1.
      const head = BigInt(Number((await pub.getBlock({ blockTag: 'latest' })).timestamp));
      const epochs = await deploy('epochs', 'EpochManager', [head - BigInt(3_600), BigInt(30 * 86_400), BigInt(3)]);
      const vault = await deploy('vault', 'TreasuryVault', [deployer.address]);
      const ledger = await deploy('ledger', 'CapitalAllocationController',
        [deployer.address, LIVE_LEDGER.pot, epochs, vault, BigInt(P.monthlyCapBps)]);
      const executor = await deploy('executor', 'BuybackExecutor', [
        deployer.address, LIVE_LEDGER.operatingAsset, LIVE_LEDGER.pot, policy, ledger,
        rewardReserve, LIVE_LEDGER.marketVault, LIVE_LEDGER.partnerReserve,
      ]);

      const budgetRole = await read<Hex>(policy, policyAbi, 'BUDGET_ROLE');
      const policyExecutorRole = await read<Hex>(policy, policyAbi, 'EXECUTOR_ROLE');
      const executorRole = await read<Hex>(executor, executorAbi, 'EXECUTOR_ROLE');
      await send('policy budget role', policy, policyAbi, 'grantRole', [budgetRole, deployer.address]);
      await send('policy executor role', policy, policyAbi, 'grantRole', [policyExecutorRole, executor]);
      await send('executor role', executor, executorAbi, 'grantRole', [executorRole, deployer.address]);
      const purchaseRole = await read<Hex>(ledger, ledgerAbi, 'PURCHASE_ROLE');
      await send('ledger purchase role', ledger, ledgerAbi, 'grantRole', [purchaseRole, executor]);
      await send('limits', executor, executorAbi, 'setLimits', [{
        maxBatch: BigInt(P.maxBatch), minDepth: BigInt(P.minDepth), maxSlippageBps: P.maxSlippageBps,
        maxParticipationBps: P.maxParticipationBps, maxPriceAge: P.maxPriceAge,
      }]);
      // The executor buys only on a venue its administrator named (finding 21).
      await send('venue', executor, executorAbi, 'setVenue', [venue, true]);

      const executorIsController = await read<Address>(LIVE_LEDGER.pot, potAbi, 'issuanceController');
      check('and the executor did not become the token\'s minter by being deployed',
        executorIsController !== executor, `issuanceController is ${executorIsController}`);
    });

    const venue = state.addresses.venue!;
    const policy = state.addresses.policy!;
    const executor = state.addresses.executor!;
    const rewardReserve = state.addresses.rewardReserve!;
    const ledger = state.addresses.ledger!;

    // ================= 2. stock the venue and the executor =================
    await phase('fund', async () => {
      const potForVenue = BigInt(1_000) * POT_UNIT;
      await send('stock the venue with $POT', LIVE_LEDGER.pot, erc20Abi, 'transfer', [venue, potForVenue]);
      await send('mint the operating asset to the executor', LIVE_LEDGER.operatingAsset, erc20Abi, 'mint',
        [executor, BigInt(P.surplus)]);
      await send('price the venue', venue, venueAbi, 'setReferencePrice', [BigInt(P.price)]);
      await send('and its fill', venue, venueAbi, 'setFillPrice', [BigInt(P.price)]);
      await send('depth', venue, venueAbi, 'setDepth', [BigInt(1_000) * CASH]);
      await send('volume', venue, venueAbi, 'setPeriodVolume', [BigInt(100_000) * CASH]);

      const stocked = await balanceOf(LIVE_LEDGER.pot, venue);
      const cash = await balanceOf(LIVE_LEDGER.operatingAsset, executor);
      check('the venue holds $POT to sell and the executor holds cash to spend',
        stocked === potForVenue && cash === BigInt(P.surplus), `${stocked} POT atoms, ${cash} cash atoms`);
    });

    // ================= 3. a budget decided before the period, computed on chain =================
    await phase('policy', async () => {
      await send('set the policy for period 1', policy, policyAbi, 'setPolicy',
        [BigInt(1), BigInt(P.buybackBudget), BigInt(P.partnerBudget), P.carryOverBps]);

      const refusedNow = await refusalOf(policy, policyAbi, 'setPolicy', [BigInt(0), BigInt(1), BigInt(1), 0]);
      check('a policy cannot be set for a period that is not in the future', refusedNow === 'NotInFuture',
        refusedNow ?? 'it was allowed');

      await send('open period 1', policy, policyAbi, 'openPeriod', [BigInt(1), {
        surplus: BigInt(P.surplus), approvedCosts: BigInt(P.approvedCosts), lossToRecover: BigInt(P.lossToRecover),
        cashFloor: BigInt(P.cashFloor), evidenceHash: '0x' + '11'.repeat(32) as Hex,
      }]);

      const period = await read<{ buybackBudget: bigint; partnerBudget: bigint }>(policy, policyAbi, 'periodOf', [BigInt(1)]);
      const available = BigInt(P.surplus) - BigInt(P.approvedCosts) - BigInt(P.lossToRecover) - BigInt(P.cashFloor);
      check('the budget is what the period\'s own books leave, not what the policy asked for',
        period.buybackBudget === BigInt(P.buybackBudget) && period.partnerBudget === BigInt(P.partnerBudget)
          && period.buybackBudget + period.partnerBudget <= available,
        `available ${available}, F_buyback ${period.buybackBudget}, F_partnerPOT ${period.partnerBudget}`);
      fact('available', available.toString());
    });

    // ================= 4. four destinations =================
    await phase('execute', async () => {
      const size = BigInt(P.tradeSize);
      const potBefore = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'totalSupply');
      const ceilingBefore = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'maxSupplyEffective');
      const rewardBefore = await balanceOf(LIVE_LEDGER.pot, rewardReserve);
      const liquidityBefore = await balanceOf(LIVE_LEDGER.pot, LIVE_LEDGER.marketVault);
      const partnerBefore = await balanceOf(LIVE_LEDGER.pot, LIVE_LEDGER.partnerReserve);
      const buybackRemainingBefore = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), false]);

      for (const [name, destination] of Object.entries(DESTINATION)) {
        await send(`fresh observation before ${name}`, venue, venueAbi, 'setUpdatedAt',
          [BigInt(Number((await pub.getBlock({ blockTag: 'latest' })).timestamp))]);
        await send(`buy for ${name}`, executor, executorAbi, 'execute',
          [BigInt(1), destination, venue, size, BigInt(0)]);
      }

      const burned = await read<bigint>(executor, executorAbi, 'burnedTotal');
      const restocked = await read<bigint>(executor, executorAbi, 'restockedTotal');
      const liquidity = await read<bigint>(executor, executorAbi, 'liquidityTotal');
      const delivered = await read<bigint>(executor, executorAbi, 'partnerDeliveredTotal');
      fact('burned', burned.toString());
      fact('restocked', restocked.toString());
      fact('liquidity', liquidity.toString());
      fact('partnerDelivered', delivered.toString());

      const supplyAfter = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'totalSupply');
      const ceilingAfter = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'maxSupplyEffective');
      check('the burn lowered the live token\'s supply by exactly what was burned',
        potBefore - supplyAfter === burned, `${potBefore} → ${supplyAfter}, burned ${burned}`);
      check('and lowered the issuance ceiling by exactly the same, so no mint space reopened',
        ceilingBefore - ceilingAfter === burned, `${ceilingBefore} → ${ceilingAfter}`);
      const completeAfter = await read<bigint>(LIVE_LEDGER.pot, potAbi, 'completeSupply');
      check('issuance headroom is what it was before the burn',
        ceilingAfter - completeAfter === BigInt(state.facts.headroomBefore),
        `${ceilingAfter - completeAfter} vs ${state.facts.headroomBefore}`);

      check('the restock landed in the reward reserve',
        (await balanceOf(LIVE_LEDGER.pot, rewardReserve)) - rewardBefore === restocked, `${restocked} atoms`);
      check('the liquidity allocation landed in the live market vault',
        (await balanceOf(LIVE_LEDGER.pot, LIVE_LEDGER.marketVault)) - liquidityBefore === liquidity, `${liquidity} atoms`);
      check('the partner delivery landed in the live partner reserve',
        (await balanceOf(LIVE_LEDGER.pot, LIVE_LEDGER.partnerReserve)) - partnerBefore === delivered, `${delivered} atoms`);
      const month = await read<bigint>(state.addresses.epochs!, epochsAbi, 'currentEpoch');
      const countedInMonth = await read<bigint>(ledger, ledgerAbi, 'monthlyRewardCommitted', [month]);
      const counted = await read<bigint>(ledger, ledgerAbi, 'purchasedPotCommitted');
      check('the partner purchase was counted against the month\'s reward cap, and no other destination was',
        counted === delivered && countedInMonth === delivered, `${counted} atoms counted in month ${month}`);
      check('four destinations, four totals, and only the burn moved the supply',
        burned > BigInt(0) && restocked === burned && liquidity === burned && delivered === burned
          && potBefore - supplyAfter === burned,
        `burned ${burned}, restocked ${restocked}, liquidity ${liquidity}, delivered ${delivered}`);

      const buybackRemaining = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), false]);
      const partnerRemaining = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), true]);
      check('the partner purchase drew its own purse and left F_buyback to the other three',
        buybackRemainingBefore - buybackRemaining === size * BigInt(3)
          && BigInt(P.partnerBudget) - partnerRemaining === size,
        `F_buyback spent ${buybackRemainingBefore - buybackRemaining}, F_partnerPOT spent ${BigInt(P.partnerBudget) - partnerRemaining}`);
      check('and the executor kept no $POT of its own',
        (await balanceOf(LIVE_LEDGER.pot, executor)) === BigInt(0), 'zero');
    });

    // ================= 5. the refusals, on a public chain =================
    await phase('refusals', async () => {
      const over = BigInt(P.maxBatch) + BigInt(1);
      const batch = await refusalOf(executor, refusalAbi, 'execute', [BigInt(1), DESTINATION.burn, venue, over, BigInt(0)]);
      check('a trade over the batch cap is refused', batch === 'BatchTooLarge', batch ?? 'it was allowed');

      await send('age the observation', venue, venueAbi, 'setUpdatedAt', [BigInt(1)]);
      const stale = await refusalOf(executor, refusalAbi, 'execute',
        [BigInt(1), DESTINATION.burn, venue, BigInt(P.tradeSize), BigInt(0)]);
      check('a trade on a stale observation is refused', stale === 'PriceStale', stale ?? 'it was allowed');
      await send('freshen the observation', venue, venueAbi, 'setUpdatedAt',
        [BigInt(Number((await pub.getBlock({ blockTag: 'latest' })).timestamp))]);

      const partnerLeft = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), true]);
      const purse = await refusalOf(executor, refusalAbi, 'execute',
        [BigInt(1), DESTINATION.partner, venue, partnerLeft + BigInt(1), BigInt(0)]);
      check('a partner trade past its own purse is refused', purse === 'OverBudget', purse ?? 'it was allowed');

      await send('pause', executor, executorAbi, 'setPaused', [true]);
      const paused = await refusalOf(executor, refusalAbi, 'execute',
        [BigInt(1), DESTINATION.burn, venue, BigInt(P.tradeSize), BigInt(0)]);
      check('a paused executor refuses', paused === 'Paused', paused ?? 'it was allowed');
      const stillThere = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), false]);
      check('and the budget is still there after the pause', stillThere > BigInt(0), `${stillThere} atoms`);
      fact('remainingAtPause', stillThere.toString());
      await send('unpause', executor, executorAbi, 'setPaused', [false]);
    });

    // ================= 6. close, and carry what the policy said =================
    await phase('close', async () => {
      const buybackLeft = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), false]);
      const partnerLeft = await read<bigint>(policy, policyAbi, 'remaining', [BigInt(1), true]);
      const unspent = buybackLeft + partnerLeft;
      await send('close period 1', policy, policyAbi, 'closePeriod', [BigInt(1)]);
      const carried = await read<bigint>(policy, policyAbi, 'carryPool');
      check('what was unspent carries at the rate the policy fixed before the period began',
        carried === (unspent * BigInt(P.carryOverBps)) / BigInt(10_000),
        `unspent ${unspent}, carried ${carried} at ${P.carryOverBps} bps`);
      const closedAgain = await refusalOf(policy, policyAbi, 'closePeriod', [BigInt(1)]);
      check('and a period cannot be closed twice', closedAgain === 'AlreadyClosed', closedAgain ?? 'it was allowed');
    });

    state.status = state.checks.every(item => item.ok) ? 'passed' : 'failed';
  } catch (error) {
    state.status = 'failed';
    state.failures.push(error instanceof Error ? error.message : String(error));
    log(`stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  save();
  return state;
}
