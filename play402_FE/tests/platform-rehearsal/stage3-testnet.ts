/**
 * Stage-3 acceptance on the public Robinhood testnet (K3-7).
 *
 * One funding, one confirmation, one claim and one project disbursement — **on the same ledger** stage 2 left
 * behind. The Houses that bought Seats in the K2-8 run vote with the seat power those Seats actually earned, and
 * the operating distribution is weighted by the same epoch. Nothing here is a fresh world built for the demo.
 *
 * What is a stand-in, and said so plainly: the **operating asset** is a token deployed for this run, because the
 * operating side holds nothing real on a test network. The `$POT`, the Houses, the Seats, the seat power and the
 * epoch calendar are all the live ones.
 *
 * Resumable: the state file is written after every phase and a completed phase is skipped on a restart.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, http, keccak256,
  stringToHex, type Abi, type Address, type Chain, type Hex,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { buildDistribution } from '../../src/adapters/distribution-engine/index';
import { readTestnetEnv } from './testnet';
import { abisFor } from './replay-fixture';
import { replayPlatformState } from './replay';

/** The stage-2 ledger this acceptance runs on, from `output/k2-8-stage2-testnet-2026-09-22/state.json`. */
export const STAGE2_LEDGER = Object.freeze({
  registry: '0xe87101c82fc04f5209dd48db18092846476e29b9' as Address,
  seats: '0x36846db7aefb78ff7e18dc974344cd5dcaa33a59' as Address,
  seatPower: '0x100d3856e9dadf4858937215ce4ff964f9e5549e' as Address,
  sale: '0x570b45e99340abd2dcf2ec974ed65e8706592ee2' as Address,
  epochs: '0x408EeB610B37f3B0f1A713f9a270579C2eDceE89' as Address,
});

/** The block the stage-2 run deployed its first contract in. The replay reaches back to here, so one pass
 * covers both stages — the Seats and allocations of K2-8 and the distribution and round of this card. */
export const STAGE2_FROM_BLOCK = 122_815_162;

const ROLE_INDEX = { guardian: 1, operator: 6, community: 7, channel: 8, alice: 9, bob: 10, carol: 11 } as const;
type Role = keyof typeof ROLE_INDEX | 'deployer';

export const STAGE3_TESTNET_PARAMETERS = Object.freeze({
  /** The operating asset of this run: six decimals, like a stable, and a stand-in for one. */
  assetDecimals: 6,
  distributionBudget: '1000000000',
  growthBudget: '500000000',
  reviewPeriod: 60,
  votingOpensIn: 60,
  votingLasts: 180,
  quorumBps: 1_000,
  projectCapBps: 6_000,
  gasFloorWei: '30000000000000',
  gasTopUpWei: '60000000000000',
});

type Tx = Readonly<{ label: string; hash: Hex; block: number; gasUsed: string }>;
type Check = { check: string; ok: boolean; detail: string };

export type Stage3TestnetState = {
  version: 1;
  mode: 'public-testnet';
  executionKind: 'stage-3-acceptance';
  startedAt: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  parameters: typeof STAGE3_TESTNET_PARAMETERS;
  accounts: Record<string, string>;
  addresses: Partial<Record<string, Address>>;
  schedule: Partial<Record<string, number>>;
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

export async function runStage3Testnet(options: Readonly<{ envFile: string; outDir: string; log?: (line: string) => void }>): Promise<Stage3TestnetState> {
  const env = readTestnetEnv(options.envFile);
  const P = STAGE3_TESTNET_PARAMETERS;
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
  const accounts = {
    deployer,
    ...Object.fromEntries(Object.entries(ROLE_INDEX).map(([name, index]) => [name, mnemonicToAccount(env.rolesMnemonic, { addressIndex: index })])),
  } as Record<Role, ReturnType<typeof privateKeyToAccount>>;
  const roleNames = Object.keys(accounts) as Role[];
  const walletFor = (name: Role) => createWalletClient({ account: accounts[name], chain, transport });

  const state: Stage3TestnetState = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Stage3TestnetState)
    : {
      version: 1, mode: 'public-testnet', executionKind: 'stage-3-acceptance', startedAt: new Date().toISOString(),
      chainId: env.chainId, rpcUrl: env.rpcUrl, explorerUrl: env.explorerUrl, parameters: P,
      accounts: Object.fromEntries(roleNames.map(name => [name, accounts[name].address])),
      addresses: {}, schedule: {}, facts: {}, phases: {}, txs: [], checks: [], status: 'running', failures: [], log: [],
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

  const nowChain = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  async function waitForChainTime(target: number, label: string) {
    for (;;) {
      const now = await nowChain();
      if (now >= target) return now;
      log(`waiting ${target - now}s for ${label}`);
      await sleep(Math.min(20000, Math.max(2000, (target - now) * 1000)));
    }
  }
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
  async function send(from: Role, label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<Tx> {
    const hash = await walletFor(from).writeContract({ address, abi, functionName, args, account: accounts[from], chain });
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
    const hash = await walletFor('deployer').deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: accounts.deployer, chain });
    const receipt = await receiptOf(hash);
    if (!receipt.contractAddress) throw new Error(`${label}: deployment failed (${explorer(hash)})`);
    state.addresses[label] = receipt.contractAddress;
    state.txs.push({ label: `deploy ${label}`, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() });
    log(`${label}: deployed at ${receipt.contractAddress}, gas ${receipt.gasUsed}, ${explorer(hash)}`);
    return receipt.contractAddress;
  }
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    (await pub.readContract({ address, abi, functionName, args })) as T;
  async function refusalOf(from: Role, address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<string | null> {
    try {
      await pub.simulateContract({ address, abi, functionName, args, account: accounts[from] });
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

  const seatsAbi = abiOf('SeatController');
  const powerAbi = abiOf('SeatPowerController');
  const registryAbi = abiOf('HouseRegistry');
  const epochsAbi = abiOf('EpochManager');
  const tokenAbi = abiOf('MockERC20');
  const managerAbi = abiOf('PartnerDistributionManager');
  const distributorAbi = abiOf('PartnerDistributor');
  const growthAbi = abiOf('GrowthBudgetGovernor');

  try {
    // ================= 0. the ledger stage 2 left behind =================
    await phase('preflight', async () => {
      for (const [name, address] of Object.entries(STAGE2_LEDGER)) {
        const code = await pub.getBytecode({ address });
        if (!code || code === '0x') throw new Error(`${name} has no code at ${address}`);
      }
      const positions = Number(await read<bigint>(STAGE2_LEDGER.seats, seatsAbi, 'positionCount'));
      const houses = Number(await read<bigint>(STAGE2_LEDGER.registry, registryAbi, 'houseCount'));
      check('the stage-2 ledger is still there, with its Houses and Seats', positions > 0 && houses > 0, `${positions} positions, ${houses} houses`);
      fact('positionCount', String(positions));
      fact('houseCount', String(houses));
      const epochLength = Number(await read<bigint>(STAGE2_LEDGER.epochs, epochsAbi, 'EPOCH_LENGTH'));
      fact('epochLength', String(epochLength));
      const balance = await pub.getBalance({ address: accounts.deployer.address });
      check('the deployer can pay for the run', balance > BigInt(P.gasFloorWei) * BigInt(20), `${balance} wei`);
    });

    // ================= 1. settle the weights, on the live calendar =================
    await phase('settle-weights', async () => {
      const positions = Number(state.facts.positionCount);
      const now = await nowChain();
      const currentEpoch = Number(await read<bigint>(STAGE2_LEDGER.epochs, epochsAbi, 'epochAt', [BigInt(now)]));
      // The last epoch that has ended. Its figures are final once every position is accrued past its end.
      const weightEpoch = currentEpoch - 1;
      for (let id = 1; id <= positions; id++) {
        await send('deployer', `poke position ${id}`, STAGE2_LEDGER.seatPower, powerAbi, 'poke', [BigInt(id)]);
      }
      const settled = await read<boolean>(STAGE2_LEDGER.seatPower, powerAbi, 'isEpochSettled', [BigInt(weightEpoch), BigInt(positions)]);
      check('a closed epoch is only final once every position is accrued past its end', settled, `epoch ${weightEpoch} settled after ${positions} pokes`);
      const total = await read<bigint>(STAGE2_LEDGER.seatPower, powerAbi, 'epochPower', [BigInt(weightEpoch)]);
      check('and it carries the seat power those Seats actually earned', total > BigInt(0), `${total} seat-seconds in epoch ${weightEpoch}`);
      fact('weightEpoch', String(weightEpoch));
      fact('totalWeight', total.toString());
      for (const role of ['alice', 'bob'] as const) {
        const houseId = Number(await read<bigint>(STAGE2_LEDGER.registry, registryAbi, 'houseIdOf', [accounts[role].address]));
        const weight = await read<bigint>(STAGE2_LEDGER.seatPower, powerAbi, 'houseEpochPower', [BigInt(houseId), BigInt(weightEpoch)]);
        fact(`house:${role}`, String(houseId));
        fact(`weight:${role}`, weight.toString());
        log(`${role}: house ${houseId}, ${weight} seat-seconds in epoch ${weightEpoch}`);
      }
      check('both Houses of the founding sale have weight in that epoch', BigInt(state.facts['weight:alice']) > BigInt(0) && BigInt(state.facts['weight:bob']) > BigInt(0), `${state.facts['weight:alice']} and ${state.facts['weight:bob']}`);
    });

    // ================= 2. deploy the stage-3 contracts =================
    await phase('deploy', async () => {
      await deploy('asset', 'MockERC20', ['Playpot operating stand-in', 'OPS', P.assetDecimals]);
      await deploy('distributions', 'PartnerDistributionManager', [
        accounts.deployer.address, accounts.guardian.address, STAGE2_LEDGER.epochs, BigInt(P.reviewPeriod),
      ]);
      await deploy('growth', 'GrowthBudgetGovernor', [
        accounts.deployer.address, accounts.guardian.address, STAGE2_LEDGER.registry, STAGE2_LEDGER.seats, STAGE2_LEDGER.seatPower,
      ]);
      state.addresses.distributor = await read<Address>(state.addresses.distributions!, managerAbi, 'DISTRIBUTOR');
      state.addresses.reserve = await read<Address>(state.addresses.distributions!, managerAbi, 'RESERVE');
      state.addresses.grantEscrow = await read<Address>(state.addresses.growth!, growthAbi, 'ESCROW');
      save();
      await send('deployer', 'roles', state.addresses.distributions!, managerAbi, 'grantRole', [keccak256(stringToHex('PUBLISHER_ROLE')), accounts.deployer.address]);
      await send('deployer', 'roles', state.addresses.distributions!, managerAbi, 'grantRole', [keccak256(stringToHex('CONFIRMER_ROLE')), accounts.deployer.address]);
    });

    const asset = state.addresses.asset!;
    const manager = state.addresses.distributions!;
    const distributor = state.addresses.distributor!;
    const reserve = state.addresses.reserve!;
    const growth = state.addresses.growth!;
    const grantEscrow = state.addresses.grantEscrow!;

    // ================= 3. the budgets reach their custody first =================
    await phase('fund', async () => {
      for (const role of ['alice', 'bob'] as const) {
        const balance = await pub.getBalance({ address: accounts[role].address });
        if (balance < BigInt(P.gasFloorWei)) {
          const hash = await walletFor('deployer').sendTransaction({ to: accounts[role].address, value: BigInt(P.gasTopUpWei), account: accounts.deployer, chain });
          await receiptOf(hash);
          log(`${role} topped up with ${P.gasTopUpWei} wei`);
        }
      }
      await send('deployer', 'fund the distribution reserve', asset, tokenAbi, 'mint', [reserve, BigInt(P.distributionBudget)]);
      await send('deployer', 'fund the grant escrow', asset, tokenAbi, 'mint', [grantEscrow, BigInt(P.growthBudget)]);
      check('both budgets are in their own custody before anything is promised',
        (await read<bigint>(asset, tokenAbi, 'balanceOf', [reserve])) >= BigInt(P.distributionBudget)
          && (await read<bigint>(asset, tokenAbi, 'balanceOf', [grantEscrow])) >= BigInt(P.growthBudget),
        `${P.distributionBudget} for the distribution, ${P.growthBudget} for the growth round`);
    });

    // ================= 4. the operating distribution: propose, fund, review, confirm =================
    await phase('distribution', async () => {
      const weightEpoch = Number(state.facts.weightEpoch);
      const set = buildDistribution({
        chainId: env.chainId,
        distributor,
        rootId: 1,
        epochId: weightEpoch,
        calculationVersion: 'distribution-engine-v1',
        budgets: [{ asset, amount: P.distributionBudget }],
        weights: (['alice', 'bob'] as const).map(role => ({
          houseId: Number(state.facts[`house:${role}`]),
          beneficiary: accounts[role].address.toLowerCase(),
          weight: state.facts[`weight:${role}`],
        })),
        tranches: [{ delaySeconds: 0, bps: 10_000 }],
      });
      writeFileSync(`${options.outDir}/distribution.json`, serialize(set));
      const line = set.lines[0];
      check('the engine split the budget by the same epoch\'s seat power', set.allocations.length === 2, `${set.allocations.length} allocations, root ${set.root.slice(0, 10)}…`);
      check('and its remainder is a figure of its own', BigInt(line.declaredTotal) === BigInt(line.leafTotal) + BigInt(line.remainder), `${line.leafTotal} distributed, ${line.remainder} left over`);
      fact('distributionRoot', set.root);
      fact('leafTotal', line.leafTotal);
      fact('remainder', line.remainder);

      await send('deployer', 'propose the distribution', manager, managerAbi, 'propose', [{
        expectedRootId: BigInt(1), epochId: BigInt(weightEpoch), merkleRoot: set.root as Hex,
        snapshotHash: keccak256(stringToHex(`stage3-snapshot-epoch-${weightEpoch}`)),
        calculationVersion: keccak256(stringToHex('distribution-engine-v1')),
        rightsVersion: keccak256(stringToHex('rights-manifest-stage2-rehearsal')),
        eligibilityVersion: keccak256(stringToHex('stage3-eligibility-v1')),
        leafCount: BigInt(set.leafCount), scheduleId: BigInt(1),
        assets: [asset], declaredTotals: [BigInt(line.declaredTotal)],
        leafTotals: [BigInt(line.leafTotal)], remainders: [BigInt(line.remainder)],
      }]);
      const early = await refusalOf('deployer', manager, managerAbi, 'confirm', [BigInt(1)]);
      check('a root cannot be confirmed before it is funded', early === 'NotFunded', `refused with ${early}`);

      const reserveBefore = await read<bigint>(asset, tokenAbi, 'balanceOf', [reserve]);
      await send('deployer', 'fund the distribution', manager, managerAbi, 'fund', [BigInt(1)]);
      const held = await read<bigint>(asset, tokenAbi, 'balanceOf', [distributor]);
      check('funding moved the leaves and left the remainder behind', held === BigInt(line.leafTotal)
        && (await read<bigint>(asset, tokenAbi, 'balanceOf', [reserve])) === reserveBefore - BigInt(line.leafTotal),
        `${held} in the distributor, ${line.remainder} still in the reserve`);

      const root = await read<{ reviewDeadline: bigint }>(manager, managerAbi, 'rootOf', [BigInt(1)]);
      const inReview = await refusalOf('deployer', manager, managerAbi, 'confirm', [BigInt(1)]);
      check('and it stays open to review before anyone may confirm it', inReview === 'ReviewPeriodOpen', `refused with ${inReview}`);
      await waitForChainTime(Number(root.reviewDeadline), 'the review window to pass');
      await send('deployer', 'confirm the distribution', manager, managerAbi, 'confirm', [BigInt(1)]);
      check('the distribution is confirmed', Number((await read<{ status: number }>(manager, managerAbi, 'rootOf', [BigInt(1)])).status) === 3, 'status 3 (confirmed)');
    });

    // ================= 5. a claim, by the House that earned it =================
    await phase('claim', async () => {
      const set = JSON.parse(readFileSync(`${options.outDir}/distribution.json`, 'utf8')) as ReturnType<typeof buildDistribution>;
      const mine = set.allocations.find(item => item.beneficiary.toLowerCase() === accounts.alice.address.toLowerCase());
      if (!mine) throw new Error('the engine left alice out of its own set');
      const before = await read<bigint>(asset, tokenAbi, 'balanceOf', [accounts.alice.address]);
      await send('alice', 'claim the distribution', distributor, distributorAbi, 'claim', [
        BigInt(1), BigInt(mine.allocationId), BigInt(mine.houseId), asset, BigInt(mine.amount), BigInt(mine.trancheId), mine.proof as Hex[],
      ]);
      const after = await read<bigint>(asset, tokenAbi, 'balanceOf', [accounts.alice.address]);
      check('the House took exactly its own line', after - before === BigInt(mine.amount), `${mine.amount} to ${accounts.alice.address}`);
      const twice = await refusalOf('alice', distributor, distributorAbi, 'claim', [
        BigInt(1), BigInt(mine.allocationId), BigInt(mine.houseId), asset, BigInt(mine.amount), BigInt(mine.trancheId), mine.proof as Hex[],
      ]);
      check('and only once', twice === 'AlreadyClaimed', `refused with ${twice}`);
      const outstanding = await read<bigint>(distributor, distributorAbi, 'outstanding', [BigInt(1), asset]);
      const claimed = await read<bigint>(distributor, distributorAbi, 'claimed', [BigInt(1), asset]);
      check('claimed + outstanding == funded, to the atom', claimed + outstanding === BigInt(state.facts.leafTotal), `${claimed} claimed, ${outstanding} still owed`);
      fact('claimedAmount', mine.amount);
    });

    // ================= 6. a growth round, and one project disbursement =================
    await phase('round', async () => {
      const weightEpoch = Number(state.facts.weightEpoch);
      const now = await nowChain();
      const votingStart = now + P.votingOpensIn;
      const votingEnd = votingStart + P.votingLasts;
      state.schedule = { votingStart, votingEnd };
      save();
      const bobHouse = BigInt(state.facts['house:bob']);
      await send('deployer', 'open the round', growth, growthAbi, 'openRound', [{
        expectedRoundId: BigInt(1), asset, budget: BigInt(P.growthBudget), weightEpochId: BigInt(weightEpoch),
        votingStart: BigInt(votingStart), votingEnd: BigInt(votingEnd),
        quorumBps: P.quorumBps, projectCapBps: P.projectCapBps,
        termsHash: keccak256(stringToHex('stage3-round-terms-v1')),
        projects: [
          { recipient: accounts.community.address, milestoneBps: [6_000, 4_000], relatedHouses: [] },
          // The second project declares Bob's House as related, so Bob may not vote for it.
          { recipient: accounts.channel.address, milestoneBps: [10_000], relatedHouses: [bobHouse] },
        ],
      }]);
      await waitForChainTime(votingStart, 'the voting window to open');
      const recused = await refusalOf('bob', growth, growthAbi, 'vote', [BigInt(1), bobHouse, [BigInt(2)], [BigInt(state.facts['weight:bob'])]]);
      check('a related House cannot vote for its own project', recused === 'RelatedParty', `refused with ${recused}`);
      await send('alice', 'vote', growth, growthAbi, 'vote', [BigInt(1), BigInt(state.facts['house:alice']), [BigInt(1), BigInt(2)], [
        BigInt(state.facts['weight:alice']) / BigInt(2), BigInt(state.facts['weight:alice']) / BigInt(4),
      ]]);
      await send('bob', 'vote', growth, growthAbi, 'vote', [BigInt(1), bobHouse, [BigInt(1)], [BigInt(state.facts['weight:bob'])]]);

      await waitForChainTime(votingEnd, 'the voting window to close');
      await send('deployer', 'finalise the round', growth, growthAbi, 'finalise', [BigInt(1)]);
      const round = await read<{ budget: bigint; awarded: bigint; retained: bigint; projectCapBps: number; status: number }>(growth, growthAbi, 'roundOf', [BigInt(1)]);
      check('the round is decided', Number(round.status) === 2, 'status 2 (decided)');
      check('awarded + retained == budget, to the atom', round.awarded + round.retained === round.budget, `${round.awarded} awarded, ${round.retained} retained`);
      const cap = (round.budget * BigInt(round.projectCapBps)) / BigInt(10_000);
      const first = await read<{ award: bigint; recipient: Address }>(growth, growthAbi, 'projectOf', [BigInt(1), BigInt(1)]);
      check('and the cap capped, with its leftover retained rather than moved to the other project', first.award <= cap, `${first.award} against a cap of ${cap}`);
      fact('awarded', round.awarded.toString());
      fact('retained', round.retained.toString());

      const before = await read<bigint>(asset, tokenAbi, 'balanceOf', [first.recipient]);
      await send('deployer', 'confirm a milestone', growth, growthAbi, 'confirmMilestone', [BigInt(1), BigInt(1), BigInt(0)]);
      const after = await read<bigint>(asset, tokenAbi, 'balanceOf', [first.recipient]);
      const paid = after - before;
      check('a project was disbursed, one milestone at a time', paid > BigInt(0) && paid === (first.award * BigInt(6_000)) / BigInt(10_000), `${paid} of ${first.award} paid on milestone 1`);
      const notAgain = await refusalOf('deployer', growth, growthAbi, 'confirmMilestone', [BigInt(1), BigInt(1), BigInt(0)]);
      check('and a milestone is paid once', notAgain === 'MilestoneAlreadyConfirmed', `refused with ${notAgain}`);
      fact('milestonePaid', paid.toString());
    });

    // ================= 7. the ledger replays from its own events =================
    await phase('replay', async () => {
      // Back to the block stage 2 deployed in, so one pass covers both stages: the Seats and sale allocations
      // K2-8 created and the distribution and round this card added to them. A replay of only this run's blocks
      // would say nothing about `positionId` or `allocationId`, and the check below would be claiming more than
      // it proved.
      const report = await replayPlatformState({
        rpcUrl: env.rpcUrl, chainId: env.chainId, abis: abisFor(artifactsDir),
        fromBlock: STAGE2_FROM_BLOCK, maxBlocks: 9_000,
        addresses: { seats: STAGE2_LEDGER.seats, sale: STAGE2_LEDGER.sale, distributions: manager, distributor, growth },
        log: line => log(`replay: ${line}`),
      });
      writeFileSync(`${options.outDir}/replay.json`, serialize(report));
      check('every identifier rebuilds from the chain\'s own events and agrees with the contracts',
        report.status === 'agrees', `${report.records.length} records, ${report.disagreements.length} disagree`);
      check('and the replay covered both stages on one ledger, not just this run',
        report.counts.position > 0 && report.counts.allocation > 0 && report.counts.distribution > 0 && report.counts.budget > 0,
        `${report.counts.position} positions, ${report.counts.allocation} sale allocations, ${report.counts.distribution} distributions, ${report.counts.budget} budgets`);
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
