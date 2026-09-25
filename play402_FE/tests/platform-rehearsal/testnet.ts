/**
 * Card 17 and the testnet part of K1-8: the stage-1 pipeline on a public test network, in real time.
 *
 *   deploy the K1 stack from the decided genesis table (plan A) with EOA stand-ins for the Timelock, the Guardian
 *   and the multisigs -> register Dailypot and deploy DailypotRounds as dApp 1 -> for each epoch: tickets ->
 *   payShare -> sweep -> (round 1 only) freeze, fetch the bound drand beacon, fulfil, settle, claim the jackpot ->
 *   snapshot -> engine -> propose -> challenge period -> confirm -> claims -> Python replay -> index the chain ->
 *   public ledger and checks.
 *
 * Differences from the local runner: no time warps (every wait is a real wait on the chain clock), keys come from
 * an env file that never enters version control, every step is persisted so a crash resumes where it stopped, and
 * the epoch, challenge and first-round windows are parameters so a run fits in an afternoon. Everything deployed
 * here is a rehearsal: the token is named as such, the addresses are throwaway, no number is a decision.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, defineChain, http, keccak256, maxUint256, parseAbiItem, stringToHex,
  type Abi, type Address, type Chain, type Hex,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { computeEpochRewards, type EpochRewards } from '../../src/adapters/pol-reward-engine/index';
import { buildEpochSnapshot, type EpochSnapshot } from '../../src/adapters/pol-reward-engine/snapshot';
import { runFulfilmentStep } from '../../src/adapters/drand-fulfilment-step';
import { createRelayTransport } from '../../src/adapters/drand-relay-transport';
import { timeOf } from '../../src/adapters/drand-round-planner';
import { createMemoryStore, indexStep, type IndexOutcome } from '../../../playpot/src/lib/platform/indexer';
import { buildLedger, walletDistributions, type PlatformLedger } from '../../../playpot/src/lib/platform/read-model';
import { createRpcSource } from '../../../playpot/src/lib/platform/rpc-source';
import type { PlatformConfig } from '../../../playpot/src/lib/platform/config';
import { distributionsView, overviewView, treasuryView } from '../../../playpot/src/lib/platform/view';
import { planGenesisDeployment, serializePlan, type DeploymentPlan } from './deployment';
import { pythonReplay, type EpochRecord } from './runner';

const DAY = 86400;
const POT = BigInt('1000000000000000000');
const UNIT = BigInt(1_000_000);
const ROLE_INDEX = { guardian: 1, publisher: 2, confirmer: 3, teamBeneficiary: 4, ecosystemBeneficiary: 5, operator: 6, community: 7, channel: 8, alice: 9, bob: 10, carol: 11 } as const;
type Role = keyof typeof ROLE_INDEX | 'deployer';
const BUYERS = ['alice', 'bob', 'carol'] as const;
/** Roles that send transactions and therefore need gas from the deployer. */
const GAS_ROLES: readonly Role[] = ['publisher', 'confirmer', 'operator', 'alice', 'bob', 'carol'];

export type TestnetParameters = Readonly<{
  epochLength: number;
  seasonEpochs: number;
  challengePeriod: number;
  monthlyCapBps: number;
  marginRounds: number;
  /** Seconds between deployment and the end of Dailypot round 1 (T0 is placed in the past accordingly). */
  round1Window: number;
  batchSpacing: number;
  relays: readonly string[];
  relayTimeoutMs: number;
  confirmations: number;
  maxBlocks: number;
  gasPerRoleWei: string;
  unitMintAtoms: string;
  tokenName: string;
  contributionRateBps: number;
  userShareBps: number;
  marketPriceScaled: string;
  navScaled: string;
  launchPerEpochAtoms: string;
  launchDeadlineEpoch: number;
  epochs: readonly Readonly<Record<(typeof BUYERS)[number], readonly number[]>>[];
}>;

/** Defaults for an afternoon on the Robinhood Chain testnet; every value is a rehearsal setting, not a decision. */
export const TESTNET_PARAMETERS: TestnetParameters = Object.freeze({
  epochLength: 3600,
  seasonEpochs: 3,
  challengePeriod: 600,
  monthlyCapBps: 200,
  marginRounds: 40,
  round1Window: 1200,
  batchSpacing: 90,
  relays: ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh'],
  relayTimeoutMs: 10000,
  confirmations: 5,
  maxBlocks: 10000,
  gasPerRoleWei: '500000000000000',
  unitMintAtoms: (BigInt(1_000_000) * UNIT).toString(),
  tokenName: 'Playpot testnet rehearsal',
  contributionRateBps: 1500,
  userShareBps: 7000,
  marketPriceScaled: '10000',
  navScaled: '4000',
  launchPerEpochAtoms: (BigInt(20_000) * POT).toString(),
  launchDeadlineEpoch: 6,
  epochs: [
    { alice: [40, 30, 30], bob: [20, 30, 0], carol: [10, 0, 20] },
    { alice: [100, 100, 0], bob: [50, 50, 0], carol: [0, 0, 0] },
    { alice: [20, 20, 20], bob: [20, 20, 20], carol: [20, 20, 20] },
  ],
});

export type TestnetEnv = Readonly<{ rpcUrl: string; chainId: number; explorerUrl: string; deployerKey: Hex; rolesMnemonic: string }>;

/** Reads the ignored env file (KEY=VALUE, optional quotes). Keys never leave this process. */
export function readTestnetEnv(file: string): TestnetEnv {
  const values = new Map<string, string>();
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values.set(key, value);
  }
  const need = (key: string) => {
    const value = values.get(key);
    if (!value) throw new Error(`${key} is missing from ${file}.`);
    return value;
  };
  const chainId = Number(need('TESTNET_CHAIN_ID'));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('TESTNET_CHAIN_ID is not a positive integer.');
  const deployerKey = need('TESTNET_DEPLOYER_PRIVATE_KEY');
  if (!/^0x[0-9a-fA-F]{64}$/.test(deployerKey)) throw new Error('TESTNET_DEPLOYER_PRIVATE_KEY is not a 32-byte hex key.');
  const rolesMnemonic = need('TESTNET_ROLES_MNEMONIC');
  if (rolesMnemonic.split(/\s+/).length !== 12) throw new Error('TESTNET_ROLES_MNEMONIC is not 12 words.');
  return Object.freeze({ rpcUrl: need('TESTNET_RPC_URL'), chainId, explorerUrl: values.get('TESTNET_EXPLORER_URL') ?? '', deployerKey: deployerKey as Hex, rolesMnemonic });
}

type Artifact = Readonly<{ abi: Abi; bytecode: Hex }>;

function loadArtifact(dir: string, file: string, name = file): Artifact {
  const json = JSON.parse(readFileSync(`${dir}/${file}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

const REVENUE_CONTRIBUTED = parseAbiItem('event RevenueContributed(uint256 indexed protocolId, address indexed asset, uint256 amount, uint64 indexed epochId)');
const TICKETS_BOUGHT = parseAbiItem('event TicketsBought(uint256 indexed roundId, address indexed buyer, uint256 firstTicket, uint256 count, uint256 amount)');

type Tx = Readonly<{ label: string; hash: Hex; block: number; gasUsed: string }>;
type DrawRecord = {
  roundId: number;
  freeze?: Tx;
  targetRound?: string;
  totalTickets?: string;
  fulfil?: Readonly<{ hash: Hex; block: number; attempts: number; reason: string }>;
  settle?: Tx;
  winner?: string;
  winningTicket?: string;
  jackpotAtoms?: string;
  claim?: Tx;
  shares?: Tx[];
};
type EpochState = {
  fromBlock?: number;
  buys?: Tx[];
  draw?: DrawRecord;
  sweep?: Readonly<{ payShare: Tx; sweep: Tx; toBlock: number; contributionAtoms: string }>;
  closed?: Readonly<{ checkpoint: Tx; snapshot: EpochSnapshot; engine: EpochRewards; proposals: { rootId: number; bucket: number; total: string; proposeTx: Hex; confirmTx: Hex }[]; leaves: unknown[] }>;
  confirmed?: Readonly<{ deadline: number }>;
  claims?: { rootId: number; allocationId: number; beneficiary: string; amountAtoms: string; tx: Hex }[];
  replay?: EpochRecord['replay'];
};
export type TestnetState = {
  version: 1;
  mode: 'public-testnet';
  executionKind: 'no-funds-rehearsal';
  startedAt: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  parameters: TestnetParameters;
  accounts: Record<string, string>;
  deploy?: {
    deployBlock: number;
    t0: number;
    roundsT0: number;
    unit: Address;
    plan: unknown;
    tableHash: Hex;
    addresses: Record<string, Address>;
    txs: Tx[];
  };
  partial?: { deployBlock: number; t0: number; roundsT0: number; unit: Address; startNonce: number; stepsDone: number; postDone: number; registered?: boolean; rounds?: Address; txs: Tx[] };
  funded?: Tx[];
  epochs: Record<string, EpochState>;
  index?: { steps: IndexOutcome[]; events: number; snapshots: number; ledgerChecks: { check: string; ok: boolean; detail: string }[]; ledger: PlatformLedger; views: Record<string, string> };
  status: 'running' | 'passed' | 'failed';
  failures: string[];
  log: string[];
};

export type TestnetOptions = Readonly<{
  envFile: string;
  outDir: string;
  parameters?: Partial<TestnetParameters>;
  artifactsDir?: string;
  replayScript?: string;
  tablePath?: string;
  /** Only the named phase runs (each phase resumes from the state file). */
  phase?: 'deploy' | 'epochs' | 'index' | 'all';
  log?: (line: string) => void;
}>;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2);
}

export async function runTestnetRehearsal(options: TestnetOptions): Promise<TestnetState> {
  const env = readTestnetEnv(options.envFile);
  const parameters: TestnetParameters = Object.freeze({ ...TESTNET_PARAMETERS, ...(options.parameters ?? {}) });
  const artifactsDir = options.artifactsDir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const replayScript = options.replayScript ?? fileURLToPath(new URL('../../../x402/test/fixtures/pol-engine-replay.py', import.meta.url));
  const tablePath = options.tablePath ?? fileURLToPath(new URL('../../verification/pot-genesis-table.draft.json', import.meta.url));
  mkdirSync(options.outDir, { recursive: true });
  const stateFile = `${options.outDir}/state.json`;
  const phase = options.phase ?? 'all';
  const say = options.log ?? (() => undefined);

  const chain: Chain = defineChain({
    id: env.chainId, name: env.chainId === 46630 ? 'Robinhood Chain Testnet' : `chain ${env.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
    ...(env.explorerUrl ? { blockExplorers: { default: { name: 'explorer', url: env.explorerUrl } } } : {}),
  });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const live = await pub.getChainId();
  if (live !== env.chainId) throw new Error(`The RPC serves chain ${live}, the env file says ${env.chainId}.`);

  const deployer = privateKeyToAccount(env.deployerKey);
  const accounts = {
    deployer,
    ...Object.fromEntries(Object.entries(ROLE_INDEX).map(([name, index]) => [name, mnemonicToAccount(env.rolesMnemonic, { addressIndex: index })])),
  } as Record<Role, ReturnType<typeof privateKeyToAccount>>;
  const names = Object.keys(accounts) as Role[];
  const walletFor = (name: Role) => createWalletClient({ account: accounts[name], chain, transport });
  const walletOf = new Map<string, Role>(names.map(name => [accounts[name].address.toLowerCase(), name]));

  // ---- state: loaded when present so a crash resumes, written after every step ----
  const state: TestnetState = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, 'utf8')) as TestnetState)
    : {
        version: 1, mode: 'public-testnet', executionKind: 'no-funds-rehearsal', startedAt: new Date().toISOString(), chainId: env.chainId, rpcUrl: env.rpcUrl,
        explorerUrl: env.explorerUrl, parameters, accounts: Object.fromEntries(names.map(name => [name, accounts[name].address])), epochs: {}, status: 'running', failures: [], log: [],
      };
  if (state.chainId !== env.chainId) throw new Error(`The state file belongs to chain ${state.chainId}.`);
  for (const name of names) {
    if (state.accounts[name]?.toLowerCase() !== accounts[name].address.toLowerCase()) throw new Error(`The state file was made with other keys (${name}).`);
  }
  const save = () => writeFileSync(stateFile, serialize(state));
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    state.log.push(stamped);
    say(stamped);
    save();
  };
  const explorer = (hash: Hex) => (env.explorerUrl ? `${env.explorerUrl.replace(/\/$/, '')}/tx/${hash}` : hash);

  // ---- chain helpers: real waits, receipts with patience, one retry layer for a rate-limited public RPC ----
  const nowChain = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  // viem caches getBlockNumber for its polling interval by default; a stale head here would cut a receipt's block out of a range.
  const blockNumber = async () => Number(await pub.getBlockNumber({ cacheTime: 0 }));
  async function waitForChainTime(target: number, label: string) {
    let announced = false;
    while (true) {
      const now = await nowChain();
      if (now >= target) return now;
      if (!announced) {
        log(`waiting ${target - now}s for ${label} (chain time ${now}, target ${target})`);
        announced = true;
      }
      await sleep(Math.min(30000, Math.max(2000, (target - now) * 1000)));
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
  async function send(from: Role, label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[], value?: bigint): Promise<Tx> {
    const hash = await walletFor(from).writeContract({ address, abi, functionName, args, account: accounts[from], chain, ...(value !== undefined ? { value } : {}) });
    const receipt = await receiptOf(hash);
    if (receipt.status !== 'success') throw new Error(`${label}: ${functionName} reverted (${explorer(hash)})`);
    const tx: Tx = { label, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
    log(`${label}: ${functionName} in block ${tx.block}, gas ${tx.gasUsed}, ${explorer(hash)}`);
    return tx;
  }
  async function deployContract(label: string, artifact: Artifact, args: readonly unknown[]): Promise<Tx & { address: Address }> {
    const hash = await walletFor('deployer').deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: accounts.deployer, chain });
    const receipt = await receiptOf(hash);
    if (!receipt.contractAddress || receipt.status !== 'success') throw new Error(`${label}: deployment failed (${explorer(hash)})`);
    const tx = { label, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString(), address: receipt.contractAddress };
    log(`${label}: deployed at ${tx.address} in block ${tx.block}, gas ${tx.gasUsed}, ${explorer(hash)}`);
    return tx;
  }
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> => (await pub.readContract({ address, abi, functionName, args })) as T;

  const artifacts = {
    unit: loadArtifact(artifactsDir, 'MockERC20'),
    epochs: loadArtifact(artifactsDir, 'EpochManager'),
    vault: loadArtifact(artifactsDir, 'TreasuryVault'),
    registry: loadArtifact(artifactsDir, 'ProtocolRegistry'),
    collector: loadArtifact(artifactsDir, 'RevenueCollector'),
    pot: loadArtifact(artifactsDir, 'POTToken'),
    allocator: loadArtifact(artifactsDir, 'GenesisAllocator'),
    controller: loadArtifact(artifactsDir, 'CapitalAllocationController'),
    reserve: loadArtifact(artifactsDir, 'RewardReserve'),
    manager: loadArtifact(artifactsDir, 'RewardRootManager'),
    distributor: loadArtifact(artifactsDir, 'RewardDistributor'),
    rounds: loadArtifact(artifactsDir, 'DailypotRounds'),
    randomness: loadArtifact(artifactsDir, 'RoundRandomness'),
  } as const;
  const abiOf = (name: string) => loadArtifact(artifactsDir, name).abi;
  const P = parameters;

  // ================= phase 1: deployment from the decided genesis table =================
  // Progress is persisted step by step (`state.partial`), so a stop during the deployment resumes at the next
  // transaction instead of redeploying a second set of contracts.
  if (!state.deploy && (phase === 'deploy' || phase === 'all')) {
    const table = JSON.parse(readFileSync(tablePath, 'utf8')) as { token: { name: string; symbol: string; decimals: number } };
    const rehearsalTable = { ...table, token: { ...table.token, name: P.tokenName } };
    if (!state.partial) {
      const balance = await pub.getBalance({ address: deployer.address });
      // The deployer's own share: about 40M L2 gas at 0.01 gwei plus the L1 data component, well under 0.004 ETH on this chain.
      const needed = BigInt(P.gasPerRoleWei) * BigInt(GAS_ROLES.length) + BigInt('4000000000000000');
      if (balance < needed) throw new Error(`The deployer ${deployer.address} holds ${balance} wei; at least ${needed} wei are needed (fund it on the test network first).`);
      log(`deployer ${deployer.address} holds ${balance} wei on chain ${env.chainId}`);
      const deployBlock = await blockNumber();
      const unitTx = await deployContract('unit (mock U, 6 decimals)', artifacts.unit, ['Unit', 'U', 6]);
      const startNonce = await pub.getTransactionCount({ address: deployer.address });
      const t0 = await nowChain();
      state.partial = { deployBlock, t0, roundsT0: t0 - DAY + P.round1Window, unit: unitTx.address, startNonce, stepsDone: 0, postDone: 0, txs: [unitTx] };
      save();
    }
    const partial = state.partial;
    const { t0, roundsT0, unit } = partial;
    const plan: DeploymentPlan = planGenesisDeployment({
      table: rehearsalTable, deployer: deployer.address, startNonce: partial.startNonce, timelock: deployer.address, guardian: accounts.guardian.address,
      publisher: accounts.publisher.address, confirmer: accounts.confirmer.address, teamBeneficiary: accounts.teamBeneficiary.address,
      ecosystemBeneficiary: accounts.ecosystemBeneficiary.address, t0, epochLength: P.epochLength, seasonEpochs: P.seasonEpochs,
      challengePeriodSeconds: P.challengePeriod, monthlyCapBps: P.monthlyCapBps, unitAsset: unit,
    });
    if (partial.stepsDone === 0) log(`plan: ${plan.steps.length} steps from nonce ${partial.startNonce}, table hash ${plan.tableHash}, t0 ${t0}, rounds T0 ${roundsT0}`);
    for (const step of plan.steps.slice(partial.stepsDone)) {
      const liveNonce = await pub.getTransactionCount({ address: deployer.address });
      if (liveNonce !== step.nonce) throw new Error(`step ${step.index} ${step.artifact} expects nonce ${step.nonce}, the deployer is at ${liveNonce}; the plan cannot continue.`);
      const tx = await deployContract(`step ${step.index} ${step.artifact}`, loadArtifact(artifactsDir, step.artifact), step.args);
      if (tx.address.toLowerCase() !== step.address) throw new Error(`step ${step.index} ${step.artifact} landed at ${tx.address}, predicted ${step.address}.`);
      partial.txs.push(tx);
      partial.stepsDone = step.index + 1;
      save();
    }
    const potAbi = artifacts.pot.abi;
    const allocator = (await read<Address>(plan.addresses.pot, potAbi, 'GENESIS_ALLOCATOR')).toLowerCase() as Address;
    const distributor = (await read<Address>(plan.addresses.manager, artifacts.manager.abi, 'DISTRIBUTOR')).toLowerCase() as Address;
    if (allocator !== plan.addresses.allocator || distributor !== plan.addresses.distributor) throw new Error('The internal creations did not land at the predicted addresses.');
    if ((await read<Hex>(allocator, artifacts.allocator.abi, 'TABLE_HASH')) !== plan.tableHash) throw new Error('The allocator holds another table hash.');
    // The stand-ins are funded only after the deployment, so the deployer also sends the calls anyone may make.
    for (const [index, call] of plan.postDeploy.entries()) {
      if (index < partial.postDone) continue;
      partial.txs.push(await send('deployer', `post-deploy ${call.contract}.${call.functionName}`, call.to, abiOf(call.contract), call.functionName, call.args));
      partial.postDone = index + 1;
      save();
    }
    for (const line of plan.lines) {
      const held = await read<bigint>(plan.addresses.pot, potAbi, 'balanceOf', [line.to]);
      if (held !== BigInt(line.amount)) throw new Error(`line ${line.id} holds ${held}, expected ${line.amount}`);
    }
    // Dailypot is dApp 1: registered with the frozen contribution rate; its round contract pushes the protocol bucket to the receiver.
    if (!partial.registered) {
      partial.txs.push(await send('deployer', 'register Dailypot (protocolId 1)', plan.addresses.registry, artifacts.registry.abi, 'register',
        [keccak256(stringToHex('dailypot-agreement-v1')), keccak256(stringToHex('dailypot-revenue-scope-v1')), P.contributionRateBps, BigInt(t0 + 365 * DAY), 0]));
      partial.registered = true;
      save();
    }
    const receiver = (await read<Address>(plan.addresses.registry, artifacts.registry.abi, 'receiverOf', [BigInt(1)])).toLowerCase() as Address;
    if (!partial.rounds) {
      const roundsTx = await deployContract('DailypotRounds', artifacts.rounds, [unit, BigInt(roundsT0), P.marginRounds, accounts.community.address, accounts.channel.address, receiver]);
      partial.txs.push(roundsTx);
      partial.rounds = roundsTx.address.toLowerCase() as Address;
      save();
    }
    const randomness = (await read<Address>(partial.rounds, artifacts.rounds.abi, 'RANDOMNESS')).toLowerCase() as Address;
    state.deploy = {
      deployBlock: partial.deployBlock, t0, roundsT0, unit, plan: serializePlan(plan), tableHash: plan.tableHash,
      addresses: { ...plan.addresses, unit, receiver, rounds: partial.rounds, randomness }, txs: partial.txs,
    };
    delete state.partial;
    log(`deployment complete: ${Object.keys(state.deploy.addresses).length} addresses; round 1 of Dailypot ends at ${roundsT0 + DAY}, epoch 1 ends at ${t0 + P.epochLength}`);
    save();
  }
  if (!state.deploy) return finish();
  const D = state.deploy;
  const A = D.addresses;

  // ================= phase 1b: gas for the stand-ins, mock U for the buyers =================
  if (!state.funded && (phase === 'deploy' || phase === 'all')) {
    const funded: Tx[] = [];
    for (const role of GAS_ROLES) {
      const held = await pub.getBalance({ address: accounts[role].address });
      if (held >= BigInt(P.gasPerRoleWei)) continue;
      const hash = await walletFor('deployer').sendTransaction({ account: accounts.deployer, chain, to: accounts[role].address, value: BigInt(P.gasPerRoleWei) - held });
      const receipt = await receiptOf(hash);
      funded.push({ label: `gas for ${role}`, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() });
      log(`gas for ${role}: ${explorer(hash)}`);
    }
    for (const buyer of BUYERS) {
      funded.push(await send('deployer', `mint U to ${buyer}`, A.unit, artifacts.unit.abi, 'mint', [accounts[buyer].address, BigInt(P.unitMintAtoms)]));
      funded.push(await send(buyer, `${buyer} approves DailypotRounds`, A.unit, artifacts.unit.abi, 'approve', [A.rounds, maxUint256]));
    }
    state.funded = funded;
    save();
  }
  if (phase === 'deploy') return finish();

  // ================= phase 2: the epochs, in real time =================
  if (phase === 'epochs' || phase === 'all') {
    const store = createMemoryStore();
    for (let epochId = 1; epochId <= P.epochs.length; epochId++) {
      const key = String(epochId);
      const E: EpochState = state.epochs[key] ?? (state.epochs[key] = {});
      const epochStart = D.t0 + (epochId - 1) * P.epochLength;
      const epochEnd = epochStart + P.epochLength;
      await waitForChainTime(epochStart + 1, `epoch ${epochId} to open`);
      if (E.fromBlock === undefined) {
        E.fromBlock = await blockNumber();
        save();
      }

      // Tickets in three batches; each batch is persisted so a resumed run does not buy twice.
      if (!E.buys || E.buys.length < 3 * BUYERS.length) {
        const buys = E.buys ?? [];
        const plan = P.epochs[epochId - 1];
        for (let batch = buys.length / BUYERS.length; batch < 3; batch++) {
          if (batch > 0) await waitForChainTime((await nowChain()) + P.batchSpacing, `batch ${batch + 1} of epoch ${epochId}`);
          for (const buyer of BUYERS) {
            const count = plan[buyer][batch];
            const tx: Tx = count > 0
              ? await send(buyer, `epoch ${epochId} batch ${batch + 1}: ${buyer} buys ${count}`, A.rounds, artifacts.rounds.abi, 'buy', [BigInt(count)])
              : { label: `epoch ${epochId} batch ${batch + 1}: ${buyer} buys 0`, hash: '0x', block: 0, gasUsed: '0' };
            buys.push(tx);
            E.buys = buys;
            save();
          }
        }
      }

      // Round 1 of Dailypot ends inside epoch 1: the real draw, bound to a beacon that does not exist yet.
      if (epochId === 1) {
        const draw: DrawRecord = E.draw ?? (E.draw = { roundId: 1 });
        if (!draw.freeze) {
          await waitForChainTime(D.roundsT0 + DAY + 1, 'Dailypot round 1 to end');
          draw.freeze = await send('publisher', 'freeze round 1', A.rounds, artifacts.rounds.abi, 'freeze', [BigInt(1)]);
          const round = await read<{ targetRound: bigint; totalTickets: bigint; jackpot: bigint }>(A.rounds, artifacts.rounds.abi, 'getRound', [BigInt(1)]);
          draw.targetRound = round.targetRound.toString();
          draw.totalTickets = round.totalTickets.toString();
          draw.jackpotAtoms = round.jackpot.toString();
          log(`round 1 frozen: ${draw.totalTickets} tickets bound to drand round ${draw.targetRound}, due at ${timeOf(draw.targetRound)}`);
          save();
        }
        if (!draw.fulfil) {
          const roundKey = await read<Hex>(A.rounds, artifacts.rounds.abi, 'roundKey', [BigInt(1)]);
          const relay = createRelayTransport({ relays: [...P.relays], timeoutMs: P.relayTimeoutMs, fetchImpl: globalThis.fetch });
          await waitForChainTime(Number(timeOf(draw.targetRound!)) + 3, `beacon ${draw.targetRound} to be published`);
          for (let attempt = 1; ; attempt++) {
            const outcome = await read<readonly [Hex, bigint, boolean, boolean]>(A.randomness, artifacts.randomness.abi, 'outcomes', [roundKey]);
            const run = await runFulfilmentStep(
              { binding: { roundKey, targetRound: draw.targetRound!, fulfilled: outcome[3] }, nowSeconds: String(await nowChain()) },
              {
                transport: relay,
                submit: async (request: { roundKey: string; targetRound: string; signature: readonly [string, string] }) => {
                  const tx = await send('publisher', `fulfil drand round ${request.targetRound}`, A.randomness, artifacts.randomness.abi, 'fulfill', [request.roundKey, [BigInt(request.signature[0]), BigInt(request.signature[1])]]);
                  return tx.hash;
                },
              },
            );
            log(`fulfilment step ${attempt}: ${run.status} (${run.reason})`);
            if (run.status === 'submitted' || run.status === 'done') {
              const hash = (run.txHash ?? '0x') as Hex;
              draw.fulfil = { hash, block: run.txHash ? Number((await receiptOf(hash)).blockNumber) : 0, attempts: attempt, reason: run.reason };
              save();
              break;
            }
            if (attempt >= 30) throw new Error(`the beacon for round ${draw.targetRound} could not be delivered after ${attempt} attempts (${run.reason})`);
            await sleep(10000);
          }
        }
        if (!draw.settle) {
          draw.settle = await send('publisher', 'settle round 1', A.rounds, artifacts.rounds.abi, 'settle', [BigInt(1)]);
          const round = await read<{ status: number; winner: Address; winningTicket: bigint; jackpot: bigint }>(A.rounds, artifacts.rounds.abi, 'getRound', [BigInt(1)]);
          draw.winner = round.winner;
          draw.winningTicket = round.winningTicket.toString();
          log(`round 1 settled: status ${round.status}, ticket ${draw.winningTicket}, winner ${draw.winner} (${walletOf.get(round.winner.toLowerCase()) ?? 'unknown'})`);
          save();
        }
        if (!draw.claim) {
          const who = walletOf.get((draw.winner ?? '').toLowerCase());
          if (!who) throw new Error(`the winner ${draw.winner} is not one of the rehearsal wallets`);
          const before = await read<bigint>(A.unit, artifacts.unit.abi, 'balanceOf', [accounts[who].address]);
          draw.claim = await send(who, `${who} claims the round 1 jackpot`, A.rounds, artifacts.rounds.abi, 'claimJackpot', [BigInt(1)]);
          const after = await read<bigint>(A.unit, artifacts.unit.abi, 'balanceOf', [accounts[who].address]);
          if (after - before !== BigInt(draw.jackpotAtoms ?? '0')) throw new Error(`the jackpot paid ${after - before}, the round held ${draw.jackpotAtoms}`);
          save();
        }
        if (!draw.shares) {
          draw.shares = [
            await send('publisher', 'payShare(Community)', A.rounds, artifacts.rounds.abi, 'payShare', [0]),
            await send('publisher', 'payShare(Channel)', A.rounds, artifacts.rounds.abi, 'payShare', [1]),
          ];
          save();
        }
      }

      // The protocol bucket reaches the platform: payShare to the receiver, sweep into the vault, attributed to this epoch.
      if (!E.sweep) {
        const payShare = await send('publisher', `epoch ${epochId}: payShare(Protocol)`, A.rounds, artifacts.rounds.abi, 'payShare', [2]);
        const sweep = await send('publisher', `epoch ${epochId}: sweep`, A.collector, artifacts.collector.abi, 'sweep', [BigInt(1), A.unit]);
        // The range ends at the sweep's own block: a head read from a lagging or cached source could exclude it.
        const toBlock = sweep.block;
        const contributionAtoms = (await read<bigint>(A.collector, artifacts.collector.abi, 'contributed', [BigInt(1), A.unit, BigInt(epochId)])).toString();
        if ((await nowChain()) >= epochEnd) throw new Error(`epoch ${epochId} ended before the sweep; the contribution went to the next epoch. Use a longer epoch.`);
        E.sweep = { payShare, sweep, toBlock, contributionAtoms };
        log(`epoch ${epochId}: contribution ${contributionAtoms} atoms in blocks ${E.fromBlock}-${toBlock}`);
        save();
      }

      // The epoch closes on the chain clock; the snapshot is built from chain facts only; the roots are proposed.
      if (!E.closed) {
        await waitForChainTime(epochEnd + 1, `epoch ${epochId} to close`);
        const currentEpoch = await read<bigint>(A.epochs, artifacts.epochs.abi, 'currentEpoch');
        const checkpointed = await read<boolean>(A.controller, artifacts.controller.abi, 'monthCheckpointed', [currentEpoch]);
        const checkpoint: Tx = checkpointed
          ? { label: `checkpoint epoch ${currentEpoch} (already taken)`, hash: '0x', block: 0, gasUsed: '0' }
          : await send('publisher', `checkpoint epoch ${currentEpoch}`, A.controller, artifacts.controller.abi, 'checkpointEpoch', [currentEpoch]);
        const [appBudget, appCommitted, launchBudget, launchCommitted, monthlyCap, monthlyCommitted, ledgerVersion, rootCount] = await Promise.all([
          read<bigint>(A.controller, artifacts.controller.abi, 'bucketBudget', [BigInt(0)]),
          read<bigint>(A.controller, artifacts.controller.abi, 'bucketCommitted', [BigInt(0)]),
          read<bigint>(A.controller, artifacts.controller.abi, 'bucketBudget', [BigInt(3)]),
          read<bigint>(A.controller, artifacts.controller.abi, 'bucketCommitted', [BigInt(3)]),
          read<bigint>(A.controller, artifacts.controller.abi, 'monthlyCap', [currentEpoch]),
          read<bigint>(A.controller, artifacts.controller.abi, 'monthlyRewardCommitted', [currentEpoch]),
          read<bigint>(A.controller, artifacts.controller.abi, 'ledgerVersion'),
          read<bigint>(A.manager, artifacts.manager.abi, 'rootCount'),
        ]);
        const min = (a: bigint, b: bigint) => (a < b ? a : b);
        const appAvailable = min(appBudget - appCommitted, monthlyCap - monthlyCommitted);
        const launchAvailable = epochId <= P.launchDeadlineEpoch ? min(launchBudget - launchCommitted, BigInt(P.launchPerEpochAtoms)) : BigInt(0);
        const toBlock = E.sweep.toBlock;
        const contributionLogs = await pub.getLogs({ address: A.collector, event: REVENUE_CONTRIBUTED, fromBlock: BigInt(D.deployBlock), toBlock: BigInt(toBlock) });
        const ticketLogs = await pub.getLogs({ address: A.rounds, event: TICKETS_BOUGHT, fromBlock: BigInt(E.fromBlock), toBlock: BigInt(toBlock) });
        const history = [];
        for (let previous = Math.max(1, epochId - 3); previous < epochId; previous++) {
          history.push({ epochId: previous, contributionAtoms: (await read<bigint>(A.collector, artifacts.collector.abi, 'contributed', [BigInt(1), A.unit, BigInt(previous)])).toString() });
        }
        const snapshot = buildEpochSnapshot({
          chainId: env.chainId, epochId, blockRange: { fromBlock: E.fromBlock, toBlock }, distributor: A.distributor, asset: A.pot, nextRootId: Number(rootCount) + 1, ledgerVersion: Number(ledgerVersion),
          scheduleId: 1, tranchesBps: [10_000], rightsVersion: 'dailypot-user-rules-v1', eligibilityVersion: 'pol-eligibility-v1',
          units: { potUnit: POT.toString(), stablecoinUnit: UNIT.toString(), priceScale: '1000000' },
          price: { marketReferencePriceScaled: P.marketPriceScaled, marketBlock: toBlock, navScaled: P.navScaled, navBlock: toBlock, maxAgeBlocks: 100000 },
          budget: { appBudgetAtoms: appAvailable.toString(), launchAppBudgetAtoms: launchAvailable.toString(), launchAppProtocolId: 1, marketCapBps: 5000, navCapBps: 2500, singleDappCapBps: 2500, affiliatedCapBps: 2000 },
        }, [{
          protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: P.userShareBps, operator: accounts.operator.address,
          contributions: contributionLogs.map(entry => ({ txHash: entry.transactionHash, amountAtoms: entry.args.amount!.toString(), epochId: Number(entry.args.epochId), protocolId: Number(entry.args.protocolId) })),
          history,
          tickets: ticketLogs.map(entry => ({ roundId: Number(entry.args.roundId), buyer: entry.args.buyer!, amountAtoms: entry.args.amount!.toString() })),
        }]);
        const engine = computeEpochRewards(snapshot);
        if (engine.status !== 'computed') throw new Error(`epoch ${epochId}: engine paused (${engine.pauseReason})`);
        const snapshotContribution = snapshot.protocols.reduce((sum, protocol) => sum + protocol.contributions.reduce((inner, fact) => inner + BigInt(fact.amountAtoms), BigInt(0)), BigInt(0));
        if (snapshotContribution !== BigInt(E.sweep.contributionAtoms) || engine.proposals.length === 0) {
          writeFileSync(`${options.outDir}/epoch-${epochId}.stopped.json`, serialize({ epochId, fromBlock: E.fromBlock, toBlock, contributionAtoms: E.sweep.contributionAtoms, contributionLogs: contributionLogs.map(entry => ({ block: Number(entry.blockNumber), epochId: Number(entry.args.epochId), amount: entry.args.amount!.toString() })), tickets: ticketLogs.length, snapshot, engine }));
          throw new Error(`epoch ${epochId}: ${snapshotContribution !== BigInt(E.sweep.contributionAtoms) ? `the snapshot carries ${snapshotContribution} of ${E.sweep.contributionAtoms} contributed` : `the engine proposed no root (E_app ${engine.eAppAtoms})`}; evidence in epoch-${epochId}.stopped.json`);
        }
        log(`epoch ${epochId}: budget app ${appAvailable} launch ${launchAvailable}; E_app ${engine.eAppAtoms} (${engine.bindingTerm}); ${engine.roots.length} roots, ${engine.proposals.length} proposals`);
        const proposals: { rootId: number; bucket: number; total: string; proposeTx: Hex; confirmTx: Hex }[] = [];
        for (const [index, proposal] of engine.proposals.entries()) {
          const liveVersion = await read<bigint>(A.controller, artifacts.controller.abi, 'ledgerVersion');
          if (Number(liveVersion) !== snapshot.ledgerVersion + index) throw new Error(`ledger moved before proposal ${proposal.rootId}`);
          const tx = await send('publisher', `propose root ${proposal.rootId}`, A.manager, artifacts.manager.abi, 'propose', [{
            rootId: BigInt(proposal.rootId), epochId: BigInt(proposal.epochId), protocolId: BigInt(proposal.protocolId), bucket: proposal.bucket, total: BigInt(proposal.total),
            leafCount: BigInt(proposal.leafCount), merkleRoot: proposal.merkleRoot, snapshotHash: proposal.snapshotHash, calculationVersion: proposal.calculationVersion,
            rightsVersion: proposal.rightsVersion, eligibilityVersion: proposal.eligibilityVersion, scheduleId: BigInt(proposal.scheduleId), expectedLedgerVersion: BigInt(snapshot.ledgerVersion + index),
          }]);
          proposals.push({ rootId: proposal.rootId, bucket: proposal.bucket, total: proposal.total, proposeTx: tx.hash, confirmTx: '0x' });
        }
        const leaves = engine.roots.flatMap(root => root.leaves.map(leaf => ({
          rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, houseId: leaf.houseId, asset: leaf.asset, rawAmountAtoms: leaf.rawAmountAtoms,
          trancheId: leaf.trancheId, proof: leaf.proof, protocolId: root.protocolId, bucket: root.bucketIndex,
        })));
        E.closed = { checkpoint, snapshot, engine, proposals, leaves };
        writeFileSync(`${options.outDir}/epoch-${epochId}.snapshot.json`, serialize(snapshot));
        writeFileSync(`${options.outDir}/epoch-${epochId}.engine.json`, serialize(engine));
        save();
      }
      await store.putLeaves(E.closed.leaves as Parameters<typeof store.putLeaves>[0]);

      // The challenge period is read from the roots; the multisig stand-in confirms; every beneficiary claims.
      if (!E.confirmed) {
        let deadline = 0;
        for (const proposal of E.closed.proposals) {
          const root = await read<{ challengeDeadline: bigint }>(A.manager, artifacts.manager.abi, 'rootOf', [BigInt(proposal.rootId)]);
          deadline = Math.max(deadline, Number(root.challengeDeadline));
        }
        await waitForChainTime(deadline + 1, `the challenge period of epoch ${epochId}`);
        for (const proposal of E.closed.proposals) {
          if (proposal.confirmTx !== '0x') continue;
          const tx = await send('confirmer', `confirm root ${proposal.rootId}`, A.manager, artifacts.manager.abi, 'confirm', [BigInt(proposal.rootId)]);
          proposal.confirmTx = tx.hash;
          save();
        }
        E.confirmed = { deadline };
        save();
      }
      if (!E.claims || E.claims.length < E.closed.engine.roots.reduce((sum, root) => sum + root.leaves.length, 0)) {
        const claims = E.claims ?? [];
        const done = new Set(claims.map(claim => `${claim.rootId}:${claim.allocationId}`));
        for (const root of E.closed.engine.roots) {
          for (const leaf of root.leaves) {
            if (done.has(`${root.rootId}:${leaf.allocationId}`)) continue;
            const who = walletOf.get(leaf.beneficiary.toLowerCase());
            if (!who) throw new Error(`no wallet for ${leaf.beneficiary}`);
            const before = await read<bigint>(A.pot, artifacts.pot.abi, 'balanceOf', [accounts[who].address]);
            const tx = await send(who, `${who} claims leaf ${leaf.allocationId} of root ${root.rootId}`, A.distributor, artifacts.distributor.abi, 'claim',
              [BigInt(root.rootId), BigInt(leaf.allocationId), BigInt(leaf.houseId), BigInt(leaf.rawAmountAtoms), BigInt(leaf.trancheId), leaf.proof]);
            const after = await read<bigint>(A.pot, artifacts.pot.abi, 'balanceOf', [accounts[who].address]);
            if (after - before !== BigInt(leaf.rawAmountAtoms)) throw new Error(`claim of ${leaf.rawAmountAtoms} paid ${after - before}`);
            claims.push({ rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, amountAtoms: leaf.rawAmountAtoms, tx: tx.hash });
            E.claims = claims;
            save();
          }
        }
      }
      if (!E.replay) {
        E.replay = pythonReplay(replayScript, E.closed.snapshot, E.closed.engine);
        log(`epoch ${epochId}: E_app ${E.closed.engine.eAppAtoms} (${E.closed.engine.bindingTerm}); ${E.closed.proposals.length} roots; ${E.claims?.length ?? 0} claims; replay ${E.replay.checked ? (E.replay.matches ? 'matches' : 'MISMATCH') : 'skipped'}`);
        if (E.replay.checked && !E.replay.matches) state.failures.push(`epoch ${epochId}: the Python replay does not match the engine`);
        save();
      }
    }
    if (phase === 'epochs') return finish();
  }

  // ================= phase 3: index the chain through the RPC source and build the public ledger =================
  if (phase === 'index' || phase === 'all') {
    const store = createMemoryStore();
    for (const E of Object.values(state.epochs)) if (E.closed) await store.putLeaves(E.closed.leaves as Parameters<typeof store.putLeaves>[0]);
    const config = {
      chainId: env.chainId, addresses: { registry: A.registry, collector: A.collector, vault: A.vault, controller: A.controller, reserve: A.reserve, manager: A.manager, distributor: A.distributor, pot: A.pot, unit: A.unit },
      epoch: { t0: D.t0, length: P.epochLength },
      assets: { unit: { address: A.unit, symbol: 'U', decimals: 6 }, pot: { address: A.pot, symbol: 'POT', decimals: 18 } },
      policy: { retainedBps: 0, buybackBps: 0, polBps: 0, growthBps: 0, partnerBps: 0 }, costs: [],
      rpcUrl: env.rpcUrl, explorerUrl: env.explorerUrl, confirmations: P.confirmations, maxBlocks: P.maxBlocks, startBlock: D.deployBlock,
    } as PlatformConfig;
    const source = createRpcSource(config);
    const steps: IndexOutcome[] = [];
    for (let i = 0; i < 2000; i++) {
      const outcome = await indexStep({ source, store, config });
      steps.push(outcome);
      if (!outcome.ok) {
        if (steps.filter(step => !step.ok).length > 10) break;
        await sleep(5000);
        continue;
      }
      if (outcome.status === 'idle') break;
    }
    const events = await store.listEvents();
    const snapshots = await store.listSnapshots();
    const ledger = buildLedger({ config, cursor: await store.readCursor(), events, snapshots, leaves: await store.listLeaves() });
    const ledgerChecks: { check: string; ok: boolean; detail: string }[] = [];
    const check = (name: string, ok: boolean, detail: string) => {
      ledgerChecks.push({ check: name, ok, detail });
      if (!ok) state.failures.push(`${name}: ${detail}`);
    };
    check('indexer reached idle', steps[steps.length - 1]?.status === 'idle', JSON.stringify(steps.slice(-5).map(step => step.status)));
    const records = Object.entries(state.epochs).map(([id, E]) => ({ epochId: Number(id), E }));
    for (const { epochId, E } of records) {
      if (!E.sweep || !E.closed) continue;
      const row = ledger.protocols[0]?.contributions.find(entry => entry.epochId === epochId);
      check(`epoch ${epochId} contribution in the ledger equals the collector`, row?.amountAtoms === E.sweep.contributionAtoms, `${row?.amountAtoms} vs ${E.sweep.contributionAtoms}`);
      for (const proposal of E.closed.proposals) {
        const root = ledger.roots.find(entry => entry.rootId === proposal.rootId);
        check(`root ${proposal.rootId} confirmed and fully claimed`, root?.status === 'confirmed' && root.claimedAtoms === proposal.total && root.fundedAtoms === proposal.total, `${root?.status} claimed ${root?.claimedAtoms} of ${proposal.total}`);
      }
    }
    const liability = await read<bigint>(A.distributor, artifacts.distributor.abi, 'liability');
    check('distributor liability is zero after every claim', liability === BigInt(0), liability.toString());
    check('ledger payables equal the distributor liability', ledger.treasury.payablesAtoms === liability.toString(), ledger.treasury.payablesAtoms);
    const vaultBalance = await read<bigint>(A.unit, artifacts.unit.abi, 'balanceOf', [A.vault]);
    check('ledger vault balance equals the chain', ledger.treasury.balances[0]?.amountAtoms === vaultBalance.toString(), `${ledger.treasury.balances[0]?.amountAtoms} vs ${vaultBalance}`);
    const recorded = records.reduce((sum, { E }) => sum + BigInt(E.sweep?.contributionAtoms ?? '0'), BigInt(0));
    check('recorded revenue equals the sum of the contributions', ledger.treasury.recordedRevenue[0]?.amountAtoms === recorded.toString(), `${ledger.treasury.recordedRevenue[0]?.amountAtoms}`);
    const releasedExpected = records.flatMap(({ E }) => E.closed?.proposals ?? []).reduce((sum, proposal) => sum + BigInt(proposal.total), BigInt(0));
    check('reserve released equals the confirmed totals', ledger.treasury.rewardReserve.releasedAtoms === releasedExpected.toString(), ledger.treasury.rewardReserve.releasedAtoms);
    const genesis = BigInt((D.plan as { check: { genesisAtoms: string } }).check.genesisAtoms);
    check('complete supply equals the genesis supply', ledger.treasury.supply?.completeSupplyAtoms === genesis.toString(), String(ledger.treasury.supply?.completeSupplyAtoms));
    check(`current epoch is at least ${P.epochs.length + 1} after the closed epochs`, (ledger.currentEpoch ?? 0) >= P.epochs.length + 1, String(ledger.currentEpoch));
    for (const who of [...BUYERS, 'operator'] as const) {
      const mine = walletDistributions(ledger, accounts[who].address);
      const claimed = mine.leaves.every(leaf => leaf.status === 'claimed');
      const balance = await read<bigint>(A.pot, artifacts.pot.abi, 'balanceOf', [accounts[who].address]);
      check(`${who}: every leaf claimed and the balance equals the claimed sum`, claimed && mine.leaves.length > 0 && balance === BigInt(mine.claimedAtoms), `${mine.leaves.length} leaves, balance ${balance}, claimed ${mine.claimedAtoms}`);
    }
    const symbols = { play: 'PLAY', pot: 'POT' };
    const overview = overviewView(ledger, symbols);
    const treasury = treasuryView(ledger, symbols);
    const distributions = distributionsView(ledger, symbols);
    check('the three views render from the ledger', overview.state === 'ready' && treasury.state === 'ready' && distributions.state === 'ready', `${overview.state} ${treasury.state} ${distributions.state}`);
    if (overview.state === 'ready') check('the overview lists Dailypot first with its contribution rate', overview.dapps[0]?.name === 'Dailypot' && overview.dapps[0]?.contributionRate === '15.00%', JSON.stringify(overview.dapps[0]));
    state.index = { steps, events: events.length, snapshots: snapshots.length, ledgerChecks, ledger, views: { overview: overview.state, treasury: treasury.state, distributions: distributions.state } };
    writeFileSync(`${options.outDir}/ledger.json`, serialize(ledger));
    log(`indexed ${events.length} events and ${snapshots.length} snapshots; ${ledgerChecks.filter(item => item.ok).length}/${ledgerChecks.length} ledger checks ok`);
  }
  return finish();

  function finish(): TestnetState {
    const complete = state.deploy && Object.keys(state.epochs).length === P.epochs.length && Object.values(state.epochs).every(E => E.replay) && state.index;
    state.status = state.failures.length ? 'failed' : complete ? 'passed' : 'running';
    save();
    writeFileSync(`${options.outDir}/summary.json`, serialize(state));
    return state;
  }
}

/** A later Dailypot round (the 24-hour cadence): freeze once it has ended, deliver its beacon, settle, let the winner claim. */
export async function drawTestnetRound(options: Readonly<{ envFile: string; outDir: string; roundId: number; log?: (line: string) => void }>): Promise<DrawRecord> {
  const env = readTestnetEnv(options.envFile);
  const stateFile = `${options.outDir}/state.json`;
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as TestnetState;
  if (!state.deploy) throw new Error('nothing deployed yet');
  const P = state.parameters;
  const A = state.deploy.addresses;
  const say = options.log ?? (() => undefined);
  const chain = defineChain({ id: env.chainId, name: `chain ${env.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [env.rpcUrl] } } });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const publisher = mnemonicToAccount(env.rolesMnemonic, { addressIndex: ROLE_INDEX.publisher });
  const wallet = createWalletClient({ account: publisher, chain, transport });
  const artifactsDir = fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const rounds = loadArtifact(artifactsDir, 'DailypotRounds');
  const randomness = loadArtifact(artifactsDir, 'RoundRandomness');
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> => (await pub.readContract({ address, abi, functionName, args })) as T;
  const nowChain = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  const send = async (label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<Tx> => {
    const hash = await wallet.writeContract({ address, abi, functionName, args, account: publisher, chain });
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
    if (receipt.status !== 'success') throw new Error(`${label} reverted (${hash})`);
    const tx = { label, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
    say(`${label}: ${hash}`);
    return tx;
  };
  const draws = ((state as TestnetState & { draws?: DrawRecord[] }).draws ??= []);
  const draw = draws.find(item => item.roundId === options.roundId) ?? (() => { const item: DrawRecord = { roundId: options.roundId }; draws.push(item); return item; })();
  const save = () => writeFileSync(stateFile, serialize(state));
  const roundEnd = state.deploy.roundsT0 + options.roundId * DAY;
  if ((await nowChain()) < roundEnd) throw new Error(`round ${options.roundId} ends at ${roundEnd}; not yet`);
  const round = await read<{ status: number; targetRound: bigint; totalTickets: bigint; jackpot: bigint; winner: Address; winningTicket: bigint }>(A.rounds, rounds.abi, 'getRound', [BigInt(options.roundId)]);
  if (round.status === 0) {
    draw.freeze = await send(`freeze round ${options.roundId}`, A.rounds, rounds.abi, 'freeze', [BigInt(options.roundId)]);
    save();
  }
  const frozen = await read<{ status: number; targetRound: bigint; totalTickets: bigint; jackpot: bigint }>(A.rounds, rounds.abi, 'getRound', [BigInt(options.roundId)]);
  if (frozen.status === 4) {
    say(`round ${options.roundId} was empty`);
    save();
    return draw;
  }
  draw.targetRound = frozen.targetRound.toString();
  draw.totalTickets = frozen.totalTickets.toString();
  draw.jackpotAtoms = frozen.jackpot.toString();
  if (frozen.status === 1) {
    const roundKey = await read<Hex>(A.rounds, rounds.abi, 'roundKey', [BigInt(options.roundId)]);
    const relay = createRelayTransport({ relays: [...P.relays], timeoutMs: P.relayTimeoutMs, fetchImpl: globalThis.fetch });
    const due = Number(timeOf(draw.targetRound)) + 3;
    while ((await nowChain()) < due) await sleep(5000);
    for (let attempt = 1; ; attempt++) {
      const outcome = await read<readonly [Hex, bigint, boolean, boolean]>(A.randomness, randomness.abi, 'outcomes', [roundKey]);
      const run = await runFulfilmentStep({ binding: { roundKey, targetRound: draw.targetRound, fulfilled: outcome[3] }, nowSeconds: String(await nowChain()) }, {
        transport: relay,
        submit: async (request: { roundKey: string; targetRound: string; signature: readonly [string, string] }) =>
          (await send(`fulfil drand round ${request.targetRound}`, A.randomness, randomness.abi, 'fulfill', [request.roundKey, [BigInt(request.signature[0]), BigInt(request.signature[1])]])).hash,
      });
      say(`fulfilment step ${attempt}: ${run.status} (${run.reason})`);
      if (run.status === 'submitted' || run.status === 'done') {
        draw.fulfil = { hash: (run.txHash ?? '0x') as Hex, block: 0, attempts: attempt, reason: run.reason };
        break;
      }
      if (attempt >= 30) throw new Error(`no beacon after ${attempt} attempts (${run.reason})`);
      await sleep(10000);
    }
    draw.settle = await send(`settle round ${options.roundId}`, A.rounds, rounds.abi, 'settle', [BigInt(options.roundId)]);
    save();
  }
  const settled = await read<{ status: number; winner: Address; winningTicket: bigint; jackpot: bigint; jackpotClaimed: boolean }>(A.rounds, rounds.abi, 'getRound', [BigInt(options.roundId)]);
  draw.winner = settled.winner;
  draw.winningTicket = settled.winningTicket.toString();
  if (settled.status === 2 && !settled.jackpotClaimed) {
    const index = Object.entries(ROLE_INDEX).find(([name]) => state.accounts[name]?.toLowerCase() === settled.winner.toLowerCase());
    if (index) {
      const winner = mnemonicToAccount(env.rolesMnemonic, { addressIndex: index[1] });
      const winnerWallet = createWalletClient({ account: winner, chain, transport });
      const hash = await winnerWallet.writeContract({ address: A.rounds, abi: rounds.abi, functionName: 'claimJackpot', args: [BigInt(options.roundId)], account: winner, chain });
      const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
      draw.claim = { label: `${index[0]} claims the round ${options.roundId} jackpot`, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
      say(`${draw.claim.label}: ${hash}`);
    } else {
      say(`the winner ${settled.winner} is not a rehearsal wallet; the jackpot stays claimable by them`);
    }
  }
  save();
  return draw;
}

/** Markdown report of a testnet run for the evidence folder. */
export function renderTestnetReport(state: TestnetState): string {
  const link = (hash: string) => (state.explorerUrl && hash !== '0x' ? `[${hash.slice(0, 10)}…](${state.explorerUrl.replace(/\/$/, '')}/tx/${hash})` : hash);
  const addressLink = (address: string) => (state.explorerUrl ? `[${address}](${state.explorerUrl.replace(/\/$/, '')}/address/${address})` : address);
  const epochs = Object.entries(state.epochs).map(([id, E]) => ({ epochId: Number(id), E }));
  const draw = state.epochs['1']?.draw;
  return [
    `# Card 17 / K1-8 testnet rehearsal (${state.mode}, ${state.executionKind})`,
    '',
    `- Chain id: ${state.chainId}; started ${state.startedAt}; status: ${state.status}${state.failures.length ? ` (${state.failures.length} failures)` : ''}`,
    `- Parameters: epoch ${state.parameters.epochLength}s, challenge ${state.parameters.challengePeriod}s, first round window ${state.parameters.round1Window}s, margin ${state.parameters.marginRounds} drand rounds; every value is a rehearsal setting, not a decision`,
    `- Deployer and stand-ins are throwaway test-net keys; the Timelock, Guardian, confirmer and beneficiaries are EOAs standing in for D-K8 / D-K2c`,
    ...(state.deploy ? [`- Genesis table hash: ${state.deploy.tableHash}; platform T0 ${state.deploy.t0}; Dailypot T0 ${state.deploy.roundsT0}; deploy block ${state.deploy.deployBlock}`] : []),
    ...(state.index ? [`- Indexer: ${state.index.steps.length} steps, ${state.index.events} events, ${state.index.snapshots} snapshots`] : []),
    '',
    '## Contracts',
    '',
    '| Contract | Address |', '| --- | --- |',
    ...Object.entries(state.deploy?.addresses ?? {}).map(([name, address]) => `| ${name} | ${addressLink(address)} |`),
    '',
    '## Accounts',
    '',
    '| Role | Address |', '| --- | --- |',
    ...Object.entries(state.accounts).map(([name, address]) => `| ${name} | ${addressLink(address)} |`),
    '',
    '## Deployment transactions',
    '',
    '| Step | Block | Gas | Tx |', '| --- | --- | --- | --- |',
    ...(state.deploy?.txs ?? []).map(tx => `| ${tx.label} | ${tx.block} | ${tx.gasUsed} | ${link(tx.hash)} |`),
    '',
    '## Dailypot round 1 (real drand beacon)',
    '',
    ...(draw ? [
      `- Tickets: ${draw.totalTickets}; bound to drand round ${draw.targetRound}; freeze ${draw.freeze ? link(draw.freeze.hash) : '-'}`,
      `- Fulfilment: ${draw.fulfil ? `${link(draw.fulfil.hash)} after ${draw.fulfil.attempts} step(s) (${draw.fulfil.reason})` : '-'}`,
      `- Settled: ticket ${draw.winningTicket ?? '-'}, winner ${draw.winner ?? '-'}, jackpot ${draw.jackpotAtoms ?? '-'} atoms; settle ${draw.settle ? link(draw.settle.hash) : '-'}; claim ${draw.claim ? link(draw.claim.hash) : '-'}`,
      `- Shares: ${(draw.shares ?? []).map(tx => `${tx.label} ${link(tx.hash)}`).join('; ') || '-'}`,
    ] : ['- not run']),
    '',
    '## Epochs',
    '',
    '| Epoch | Blocks | Contribution (atoms) | E_app (atoms) | Binding | Roots | Claims | Python replay |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...epochs.map(({ epochId, E }) => `| ${epochId} | ${E.fromBlock ?? '-'}-${E.sweep?.toBlock ?? '-'} | ${E.sweep?.contributionAtoms ?? '-'} | ${E.closed?.engine.eAppAtoms ?? '-'} | ${E.closed?.engine.bindingTerm ?? '-'} | ${(E.closed?.proposals ?? []).map(p => `#${p.rootId} (${p.bucket === 3 ? 'LaunchApp' : 'App'}) ${p.total}`).join('; ') || '-'} | ${E.claims?.length ?? 0} | ${E.replay ? (E.replay.checked ? (E.replay.matches ? 'matches' : 'MISMATCH') : 'skipped') : '-'} |`),
    '',
    '## Roots and transactions',
    '',
    '| Root | Epoch | Bucket | Total (atoms) | Merkle root | propose | confirm |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...epochs.flatMap(({ epochId, E }) => (E.closed?.proposals ?? []).map(p => `| ${p.rootId} | ${epochId} | ${p.bucket === 3 ? 'LaunchApp' : 'App'} | ${p.total} | ${E.closed?.engine.roots.find(r => r.rootId === p.rootId)?.merkleRoot} | ${link(p.proposeTx)} | ${link(p.confirmTx)} |`)),
    '',
    '## Claims',
    '',
    '| Epoch | Root | Leaf | Beneficiary | Amount (atoms) | Tx |', '| --- | --- | --- | --- | --- | --- |',
    ...epochs.flatMap(({ epochId, E }) => (E.claims ?? []).map(c => `| ${epochId} | ${c.rootId} | ${c.allocationId} | ${c.beneficiary} | ${c.amountAtoms} | ${link(c.tx)} |`)),
    '',
    '## Ledger checks',
    '',
    '| Check | Result | Detail |', '| --- | --- | --- |',
    ...(state.index?.ledgerChecks ?? []).map(check => `| ${check.check} | ${check.ok ? 'ok' : 'FAILED'} | ${check.detail.replace(/\|/g, '/')} |`),
    '',
    '## Not covered by this run',
    '',
    '- No audit; the BN254 library is vendored and unaudited.',
    '- No real Timelock, Safe multisig, Guardian or beneficiary multisigs (D-K8, D-K2c): EOAs stand in.',
    '- No real settlement asset: U is a mock ERC-20 with 6 decimals (D-K10).',
    '- No Postgres: the ledger was built in memory through the platform indexer and written to ledger.json.',
    '- Prices for E_app are constants; no price source was read.',
    '',
    '## Log',
    '',
    ...state.log.map(line => `- ${line}`),
    '',
  ].join('\n');
}
