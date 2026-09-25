/**
 * K1-8 local rehearsal: the whole stage-1 pipeline on a local Anvil node, three epochs long.
 *
 *   deploy the K1 stack (illustrative parameters) -> for each epoch: Dailypot tickets -> payShare -> sweep ->
 *   canonical snapshot from chain facts -> reward engine -> propose -> challenge period -> confirm -> claims
 *   -> index the chain with the platform indexer -> public ledger and views -> third-party replay in Python.
 *
 * Local only: the runner refuses any RPC that is not on the loopback interface. No key here ever leaves the
 * test mnemonic; nothing is broadcast to a public network. Test-net rehearsal reuses this runner with the
 * card-17 RPC and wallet once they exist.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, getContractAddress, http, keccak256,
  maxUint256, parseAbiItem, stringToHex, type Abi, type Address, type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { computeEpochRewards, type EpochRewards } from '../../src/adapters/pol-reward-engine/index';
import { buildEpochSnapshot, type EpochSnapshot } from '../../src/adapters/pol-reward-engine/snapshot';
import { createMemoryStore, indexStep, type IndexOutcome } from '../../../playpot/src/lib/platform/indexer';
import { buildLedger, walletDistributions, type PlatformLedger } from '../../../playpot/src/lib/platform/read-model';
import { createRpcSource } from '../../../playpot/src/lib/platform/rpc-source';
import type { PlatformConfig } from '../../../playpot/src/lib/platform/config';
import { distributionsView, overviewView, treasuryView } from '../../../playpot/src/lib/platform/view';

const MNEMONIC = 'test test test test test test test test test test test junk';
const DAY = 86400;
const EPOCH_LENGTH = 30 * DAY;
const CHALLENGE_PERIOD = 48 * 3600;
const POT = BigInt('1000000000000000000');
const UNIT = BigInt(1_000_000);

/**
 * Rehearsal parameters. The token, inventory and bucket figures follow the decided genesis table (D-K2 plan A,
 * 2026-09-18: 8,000,000 genesis, 10,000,000 effective maximum, 2,500,000 reward reserve split App / Stake / Launch /
 * LaunchApp) and the frozen LaunchApp quota (D-K2e / D-K3c: 20,000 POT per epoch until epoch 6); the price inputs
 * and D-K6 remain illustrative.
 */
export const REHEARSAL_PARAMETERS = Object.freeze({
  genesisSupply: BigInt(8_000_000) * POT,
  maxSupplyEffective: BigInt(10_000_000) * POT,
  rewardReserve: BigInt(2_500_000) * POT,
  inventoryTotal: BigInt(2_500_000) * POT,
  appBudget: BigInt(1_500_000) * POT,
  stakeBudget: BigInt(500_000) * POT,
  launchBudget: BigInt(300_000) * POT,
  launchAppBudget: BigInt(200_000) * POT,
  launchPerEpoch: BigInt(20_000) * POT,
  launchDeadlineEpoch: 6,
  contributionRateBps: 1500,
  userShareBps: 7000,
  marketPriceScaled: '10000',
  navScaled: '4000',
  monthlyCapBps: 200,
  epochs: [
    { alice: [40, 30, 30], bob: [20, 30, 0], carol: [10, 0, 20] },
    { alice: [100, 100, 0], bob: [50, 50, 0], carol: [0, 0, 0] },
    { alice: [20, 20, 20], bob: [20, 20, 20], carol: [20, 20, 20] },
  ] as const,
});

export type RehearsalOptions = Readonly<{ rpcUrl: string; artifactsDir?: string; replayScript?: string; log?: (line: string) => void }>;

export type EpochRecord = Readonly<{
  epochId: number;
  blockRange: Readonly<{ fromBlock: number; toBlock: number }>;
  contributionAtoms: string;
  snapshot: EpochSnapshot;
  engine: EpochRewards;
  proposals: readonly Readonly<{ rootId: number; bucket: number; total: string; proposeTx: Hex; confirmTx: Hex }>[];
  claims: readonly Readonly<{ rootId: number; allocationId: number; beneficiary: string; amountAtoms: string; tx: Hex }>[];
  replay: Readonly<{ checked: boolean; matches: boolean; roots: readonly Readonly<{ rootId: number; merkleRoot: string }>[] }>;
}>;

export type RehearsalSummary = Readonly<{
  mode: 'local-anvil';
  executionKind: 'no-funds-rehearsal';
  chainId: number;
  rpcUrl: string;
  contracts: Readonly<Record<string, string>>;
  accounts: Readonly<Record<string, string>>;
  epochs: readonly EpochRecord[];
  indexer: Readonly<{ steps: readonly IndexOutcome[]; events: number; snapshots: number }>;
  ledgerChecks: readonly Readonly<{ check: string; ok: boolean; detail: string }>[];
  ledger: PlatformLedger;
  views: Readonly<{ overview: string; treasury: string; distributions: string }>;
  status: 'passed' | 'failed';
  failures: readonly string[];
}>;

type Artifact = Readonly<{ abi: Abi; bytecode: Hex }>;

function localOnly(rpcUrl: string): void {
  const url = new URL(rpcUrl);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The rehearsal only runs against a loopback RPC.');
}

function loadArtifact(dir: string, file: string, name = file): Artifact {
  const json = JSON.parse(readFileSync(`${dir}/${file}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

const REVENUE_CONTRIBUTED = parseAbiItem('event RevenueContributed(uint256 indexed protocolId, address indexed asset, uint256 amount, uint64 indexed epochId)');
const TICKETS_BOUGHT = parseAbiItem('event TicketsBought(uint256 indexed roundId, address indexed buyer, uint256 firstTicket, uint256 count, uint256 amount)');

export async function runPlatformRehearsal(options: RehearsalOptions): Promise<RehearsalSummary> {
  localOnly(options.rpcUrl);
  const log = options.log ?? (() => undefined);
  const artifactsDir = options.artifactsDir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const replayScript = options.replayScript ?? fileURLToPath(new URL('../../../x402/test/fixtures/pol-engine-replay.py', import.meta.url));
  const failures: string[] = [];
  const ledgerChecks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    ledgerChecks.push({ check: name, ok, detail });
    if (!ok) failures.push(`${name}: ${detail}`);
  };

  const transport = http(options.rpcUrl);
  const pub = createPublicClient({ chain: foundry, transport });
  const testClient = createTestClient({ mode: 'anvil', chain: foundry, transport });
  const acc = (addressIndex: number) => mnemonicToAccount(MNEMONIC, { addressIndex });
  const accounts = { deployer: acc(0), guardian: acc(1), publisher: acc(2), safe: acc(3), alice: acc(4), bob: acc(5), carol: acc(6), operator: acc(7), holding: acc(8), community: acc(9) };
  type Name = keyof typeof accounts;
  const names = Object.keys(accounts) as Name[];
  const walletFor = (name: Name) => createWalletClient({ account: accounts[name], chain: foundry, transport });
  const timelock = accounts.deployer; // the rehearsal stands an EOA in for Timelock + Safe (D-K8)
  const chainId = await pub.getChainId();

  async function deploy(name: keyof typeof artifacts, args: readonly unknown[]): Promise<Address> {
    const { abi, bytecode } = artifacts[name];
    const hash = await walletFor('deployer').deployContract({ abi, bytecode, args, account: accounts.deployer, chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress || receipt.status !== 'success') throw new Error(`deploy ${String(name)} failed`);
    log(`deployed ${String(name)} at ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }
  async function send(from: Name, address: Address, abi: Abi, functionName: string, args: readonly unknown[]) {
    const hash = await walletFor(from).writeContract({ address, abi, functionName, args, account: accounts[from], chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
    return receipt;
  }
  async function read<T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> {
    return (await pub.readContract({ address, abi, functionName, args })) as T;
  }
  async function warpTo(timestamp: number) {
    await testClient.setNextBlockTimestamp({ timestamp: BigInt(timestamp) });
    await testClient.mine({ blocks: 1 });
  }
  // viem caches getBlockNumber for its polling interval; the cached head could sit below a receipt's block (the intermittent empty epoch-3 snapshot).
  const blockNumber = async () => Number(await pub.getBlockNumber({ cacheTime: 0 }));
  const nowTs = async () => Number((await pub.getBlock()).timestamp);

  const artifacts = {
    unit: loadArtifact(artifactsDir, 'MockERC20'),
    epochs: loadArtifact(artifactsDir, 'EpochManager'),
    vault: loadArtifact(artifactsDir, 'TreasuryVault'),
    receiverImpl: loadArtifact(artifactsDir, 'RevenueReceiver'),
    registry: loadArtifact(artifactsDir, 'ProtocolRegistry'),
    collector: loadArtifact(artifactsDir, 'RevenueCollector'),
    pot: loadArtifact(artifactsDir, 'POTToken'),
    allocator: loadArtifact(artifactsDir, 'GenesisAllocator'),
    controller: loadArtifact(artifactsDir, 'CapitalAllocationController'),
    reserve: loadArtifact(artifactsDir, 'RewardReserve'),
    manager: loadArtifact(artifactsDir, 'RewardRootManager'),
    distributor: loadArtifact(artifactsDir, 'RewardDistributor'),
    rounds: loadArtifact(artifactsDir, 'DailypotRounds'),
  } as const;
  const P = REHEARSAL_PARAMETERS;

  // ---- deployment (the genesis table names the reward reserve at its precomputed address) ----
  const deployBlock = await blockNumber();
  const genesisBlock = await pub.getBlock();
  const t0 = Number(genesisBlock.timestamp) - (Number(genesisBlock.timestamp) % DAY);
  const unit = await deploy('unit', ['Unit', 'U', 6]);
  const epochs = await deploy('epochs', [BigInt(t0), BigInt(EPOCH_LENGTH), BigInt(3)]);
  const vault = await deploy('vault', [timelock.address]);
  const receiverImpl = await deploy('receiverImpl', []);
  const registry = await deploy('registry', [timelock.address, accounts.guardian.address, receiverImpl]);
  const collector = await deploy('collector', [timelock.address, registry, epochs, vault]);
  const nonce = await pub.getTransactionCount({ address: accounts.deployer.address });
  const reservePredicted = getContractAddress({ from: accounts.deployer.address, nonce: BigInt(nonce + 2) });
  const table = [{ to: reservePredicted, amount: P.rewardReserve }, { to: accounts.holding.address, amount: P.genesisSupply - P.rewardReserve }];
  const tableHash = keccak256(encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] }], [table]));
  const pot = await deploy('pot', ['Playpot', 'POT', P.genesisSupply, P.maxSupplyEffective, timelock.address, table, tableHash]);
  const controller = await deploy('controller', [timelock.address, pot, epochs, vault, BigInt(P.monthlyCapBps)]);
  const reserve = await deploy('reserve', [timelock.address, pot, controller]);
  if (reserve.toLowerCase() !== reservePredicted.toLowerCase()) throw new Error('reserve address prediction failed');
  const manager = await deploy('manager', [timelock.address, accounts.guardian.address, controller, reserve, BigInt(CHALLENGE_PERIOD)]);
  const distributor = await read<Address>(manager, artifacts.manager.abi, 'DISTRIBUTOR');
  const allocator = await read<Address>(pot, artifacts.pot.abi, 'GENESIS_ALLOCATOR');
  await send('publisher', allocator, artifacts.allocator.abi, 'distribute', []);

  const agreementHash = keccak256(stringToHex('dailypot-agreement-v1'));
  const scopeHash = keccak256(stringToHex('dailypot-revenue-scope-v1'));
  await send('deployer', registry, artifacts.registry.abi, 'setCollector', [collector]);
  await send('deployer', collector, artifacts.collector.abi, 'setQualified', [unit, true]);
  await send('deployer', registry, artifacts.registry.abi, 'register', [agreementHash, scopeHash, P.contributionRateBps, BigInt(t0 + 365 * DAY), 0]);
  const receiver = await read<Address>(registry, artifacts.registry.abi, 'receiverOf', [BigInt(1)]);
  const role = async (address: Address, abi: Abi, name: string) => read<Hex>(address, abi, name);
  await send('deployer', controller, artifacts.controller.abi, 'grantRole', [await role(controller, artifacts.controller.abi, 'ALLOCATOR_ROLE'), manager]);
  await send('deployer', vault, artifacts.vault.abi, 'grantRole', [await role(vault, artifacts.vault.abi, 'ALLOCATOR_ROLE'), controller]);
  await send('deployer', reserve, artifacts.reserve.abi, 'grantRole', [await role(reserve, artifacts.reserve.abi, 'RELEASER_ROLE'), manager]);
  await send('deployer', manager, artifacts.manager.abi, 'grantRole', [await role(manager, artifacts.manager.abi, 'PUBLISHER_ROLE'), accounts.publisher.address]);
  await send('deployer', manager, artifacts.manager.abi, 'grantRole', [await role(manager, artifacts.manager.abi, 'CONFIRMER_ROLE'), accounts.safe.address]);
  await send('deployer', controller, artifacts.controller.abi, 'setInventoryTotal', [P.inventoryTotal]);
  await send('deployer', controller, artifacts.controller.abi, 'setBucketBudget', [0, P.appBudget]);
  await send('deployer', controller, artifacts.controller.abi, 'setBucketBudget', [1, P.stakeBudget]);
  await send('deployer', controller, artifacts.controller.abi, 'setBucketBudget', [2, P.launchBudget]);
  await send('deployer', controller, artifacts.controller.abi, 'setBucketBudget', [3, P.launchAppBudget]);
  const rounds = await deploy('rounds', [unit, BigInt(t0), 40, accounts.community.address, accounts.community.address, receiver]);
  for (const player of ['alice', 'bob', 'carol'] as const) {
    await send('deployer', unit, artifacts.unit.abi, 'mint', [accounts[player].address, BigInt(1_000_000) * UNIT]);
    await send(player, unit, artifacts.unit.abi, 'approve', [rounds, maxUint256]);
  }
  const contracts = { unit, epochs, vault, receiverImpl, registry, collector, pot, allocator, controller, reserve, manager, distributor, rounds, receiver };
  const walletOf = new Map<string, Name>(names.map(name => [accounts[name].address.toLowerCase(), name]));
  const store = createMemoryStore();
  const epochRecords: EpochRecord[] = [];
  const potBalance = (address: Address) => read<bigint>(pot, artifacts.pot.abi, 'balanceOf', [address]);

  // ---- three epochs ----
  for (let epochId = 1; epochId <= 3; epochId++) {
    const epochStart = t0 + (epochId - 1) * EPOCH_LENGTH;
    if ((await nowTs()) < epochStart + 1) await warpTo(epochStart + 1);
    const fromBlock = await blockNumber();
    const plan = P.epochs[epochId - 1];
    for (let day = 0; day < 3; day++) {
      if (day > 0) await warpTo((await nowTs()) + DAY);
      for (const player of ['alice', 'bob', 'carol'] as const) {
        const count = plan[player][day];
        if (count > 0) await send(player, rounds, artifacts.rounds.abi, 'buy', [BigInt(count)]);
      }
    }
    await send('publisher', rounds, artifacts.rounds.abi, 'payShare', [2]);
    const swept = await send('publisher', collector, artifacts.collector.abi, 'sweep', [BigInt(1), unit]);
    // The range ends at the sweep's own block, never at a head read afterwards.
    const toBlock = Number(swept.blockNumber);
    const contributionAtoms = await read<bigint>(collector, artifacts.collector.abi, 'contributed', [BigInt(1), unit, BigInt(epochId)]);
    log(`epoch ${epochId}: contribution ${contributionAtoms} atoms in blocks ${fromBlock}-${toBlock}`);

    // The epoch closes; the next month is checkpointed; the snapshot is built from chain facts only.
    await warpTo(Math.max((await nowTs()) + 1, epochStart + EPOCH_LENGTH + 1));
    const currentEpoch = await read<bigint>(epochs, artifacts.epochs.abi, 'currentEpoch');
    await send('publisher', controller, artifacts.controller.abi, 'checkpointEpoch', [currentEpoch]);
    const [appBudget, appCommitted, launchBudget, launchCommitted, monthlyCap, monthlyCommitted, ledgerVersion, rootCount] = await Promise.all([
      read<bigint>(controller, artifacts.controller.abi, 'bucketBudget', [BigInt(0)]),
      read<bigint>(controller, artifacts.controller.abi, 'bucketCommitted', [BigInt(0)]),
      read<bigint>(controller, artifacts.controller.abi, 'bucketBudget', [BigInt(3)]),
      read<bigint>(controller, artifacts.controller.abi, 'bucketCommitted', [BigInt(3)]),
      read<bigint>(controller, artifacts.controller.abi, 'monthlyCap', [currentEpoch]),
      read<bigint>(controller, artifacts.controller.abi, 'monthlyRewardCommitted', [currentEpoch]),
      read<bigint>(controller, artifacts.controller.abi, 'ledgerVersion'),
      read<bigint>(manager, artifacts.manager.abi, 'rootCount'),
    ]);
    const min = (a: bigint, b: bigint) => (a < b ? a : b);
    const appAvailable = min(appBudget - appCommitted, monthlyCap - monthlyCommitted);
    const launchAvailable = epochId <= P.launchDeadlineEpoch ? min(launchBudget - launchCommitted, P.launchPerEpoch) : BigInt(0);
    const contributionLogs = await pub.getLogs({ address: collector, event: REVENUE_CONTRIBUTED, fromBlock: BigInt(deployBlock), toBlock: BigInt(toBlock) });
    const ticketLogs = await pub.getLogs({ address: rounds, event: TICKETS_BOUGHT, fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock) });
    const history = [];
    for (let previous = Math.max(1, epochId - 3); previous < epochId; previous++) {
      history.push({ epochId: previous, contributionAtoms: (await read<bigint>(collector, artifacts.collector.abi, 'contributed', [BigInt(1), unit, BigInt(previous)])).toString() });
    }
    const snapshot = buildEpochSnapshot({
      chainId, epochId, blockRange: { fromBlock, toBlock }, distributor, asset: pot, nextRootId: Number(rootCount) + 1, ledgerVersion: Number(ledgerVersion),
      scheduleId: 1, tranchesBps: [10_000], rightsVersion: 'dailypot-user-rules-v1', eligibilityVersion: 'pol-eligibility-v1',
      units: { potUnit: POT.toString(), stablecoinUnit: UNIT.toString(), priceScale: '1000000' },
      price: { marketReferencePriceScaled: P.marketPriceScaled, marketBlock: toBlock, navScaled: P.navScaled, navBlock: toBlock, maxAgeBlocks: 100 },
      budget: { appBudgetAtoms: appAvailable.toString(), launchAppBudgetAtoms: launchAvailable.toString(), launchAppProtocolId: 1, marketCapBps: 5000, navCapBps: 2500, singleDappCapBps: 2500, affiliatedCapBps: 2000 },
    }, [{
      protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: P.userShareBps, operator: accounts.operator.address,
      contributions: contributionLogs.map(entry => ({ txHash: entry.transactionHash, amountAtoms: entry.args.amount!.toString(), epochId: Number(entry.args.epochId), protocolId: Number(entry.args.protocolId) })),
      history,
      tickets: ticketLogs.map(entry => ({ roundId: Number(entry.args.roundId), buyer: entry.args.buyer!, amountAtoms: entry.args.amount!.toString() })),
    }]);
    const engine = computeEpochRewards(snapshot);
    if (engine.status !== 'computed') throw new Error(`epoch ${epochId}: engine paused (${engine.pauseReason})`);
    log(`epoch ${epochId}: budget app ${appAvailable} launch ${launchAvailable}; E_app ${engine.eAppAtoms} (${engine.bindingTerm}); ${engine.roots.length} roots, ${engine.proposals.length} proposals`);
    // The snapshot must carry exactly what the collector attributed to this epoch; a difference means the log source and
    // the contract state disagree (seen once as an empty epoch-3 snapshot), and the run stops here with the evidence.
    const snapshotContribution = snapshot.protocols.reduce((sum, protocol) => sum + protocol.contributions.reduce((inner, fact) => inner + BigInt(fact.amountAtoms), BigInt(0)), BigInt(0));
    if (snapshotContribution !== contributionAtoms || engine.proposals.length === 0) {
      const dump = join(tmpdir(), `pol-rehearsal-epoch-${epochId}-${process.pid}.json`);
      writeFileSync(dump, JSON.stringify({ epochId, fromBlock, toBlock, contributionAtoms: contributionAtoms.toString(), contributionLogs: contributionLogs.map(entry => ({ block: Number(entry.blockNumber), epochId: Number(entry.args.epochId), amount: entry.args.amount!.toString() })), tickets: ticketLogs.length, snapshot, engine }, null, 2));
      throw new Error(`epoch ${epochId}: ${snapshotContribution !== contributionAtoms ? `the snapshot carries ${snapshotContribution} of ${contributionAtoms} contributed` : `the engine proposed no root (E_app ${engine.eAppAtoms})`}; evidence in ${dump}`);
    }

    // Publish: each proposal names the ledger version it was computed against plus the proposals sent before it.
    const proposals: { rootId: number; bucket: number; total: string; proposeTx: Hex; confirmTx: Hex }[] = [];
    for (const [index, proposal] of engine.proposals.entries()) {
      const live = await read<bigint>(controller, artifacts.controller.abi, 'ledgerVersion');
      if (Number(live) !== snapshot.ledgerVersion + index) throw new Error(`ledger moved before proposal ${proposal.rootId}`);
      const receipt = await send('publisher', manager, artifacts.manager.abi, 'propose', [{
        rootId: BigInt(proposal.rootId), epochId: BigInt(proposal.epochId), protocolId: BigInt(proposal.protocolId), bucket: proposal.bucket, total: BigInt(proposal.total),
        leafCount: BigInt(proposal.leafCount), merkleRoot: proposal.merkleRoot, snapshotHash: proposal.snapshotHash, calculationVersion: proposal.calculationVersion,
        rightsVersion: proposal.rightsVersion, eligibilityVersion: proposal.eligibilityVersion, scheduleId: BigInt(proposal.scheduleId), expectedLedgerVersion: BigInt(snapshot.ledgerVersion + index),
      }]);
      proposals.push({ rootId: proposal.rootId, bucket: proposal.bucket, total: proposal.total, proposeTx: receipt.transactionHash, confirmTx: '0x' });
    }
    await store.putLeaves(engine.roots.flatMap(root => root.leaves.map(leaf => ({
      rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, houseId: leaf.houseId, asset: leaf.asset, rawAmountAtoms: leaf.rawAmountAtoms,
      trancheId: leaf.trancheId, proof: leaf.proof, protocolId: root.protocolId, bucket: root.bucketIndex,
    }))));

    // Challenge period (read from the roots themselves), confirmation by the multisig stand-in, claims by every beneficiary.
    let deadline = 0;
    for (const proposal of proposals) {
      const root = await read<{ challengeDeadline: bigint }>(manager, artifacts.manager.abi, 'rootOf', [BigInt(proposal.rootId)]);
      deadline = Math.max(deadline, Number(root.challengeDeadline));
    }
    await warpTo(deadline + 1);
    for (const proposal of proposals) {
      const receipt = await send('safe', manager, artifacts.manager.abi, 'confirm', [BigInt(proposal.rootId)]);
      proposal.confirmTx = receipt.transactionHash;
    }
    const claims: { rootId: number; allocationId: number; beneficiary: string; amountAtoms: string; tx: Hex }[] = [];
    for (const root of engine.roots) {
      for (const leaf of root.leaves) {
        const who = walletOf.get(leaf.beneficiary.toLowerCase());
        if (!who) throw new Error(`no wallet for ${leaf.beneficiary}`);
        const before = await potBalance(accounts[who].address);
        const receipt = await send(who, distributor, artifacts.distributor.abi, 'claim', [BigInt(root.rootId), BigInt(leaf.allocationId), BigInt(leaf.houseId), BigInt(leaf.rawAmountAtoms), BigInt(leaf.trancheId), leaf.proof]);
        const after = await potBalance(accounts[who].address);
        if (after - before !== BigInt(leaf.rawAmountAtoms)) throw new Error(`claim of ${leaf.rawAmountAtoms} paid ${after - before}`);
        claims.push({ rootId: root.rootId, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, amountAtoms: leaf.rawAmountAtoms, tx: receipt.transactionHash });
      }
    }
    const replay = pythonReplay(replayScript, snapshot, engine);
    log(`epoch ${epochId}: E_app ${engine.eAppAtoms} (${engine.bindingTerm}); ${proposals.length} roots; ${claims.length} claims; replay ${replay.checked ? (replay.matches ? 'matches' : 'MISMATCH') : 'skipped'}`);
    epochRecords.push({ epochId, blockRange: { fromBlock, toBlock }, contributionAtoms: contributionAtoms.toString(), snapshot, engine, proposals, claims, replay });
    if (replay.checked && !replay.matches) failures.push(`epoch ${epochId}: the Python replay does not match the engine`);
  }

  // ---- index the chain with the platform indexer and build the public ledger ----
  await testClient.mine({ blocks: 3 });
  const config = {
    chainId, addresses: { registry, collector, vault, controller, reserve, manager, distributor, pot, unit }, epoch: { t0, length: EPOCH_LENGTH },
    assets: { unit: { address: unit, symbol: 'U', decimals: 6 }, pot: { address: pot, symbol: 'POT', decimals: 18 } },
    policy: { retainedBps: 0, buybackBps: 0, polBps: 0, growthBps: 0, partnerBps: 0 }, costs: [],
    rpcUrl: options.rpcUrl, explorerUrl: '', confirmations: 2, maxBlocks: 2000, startBlock: deployBlock,
  } as PlatformConfig;
  const source = createRpcSource(config);
  const steps: IndexOutcome[] = [];
  for (let i = 0; i < 50; i++) {
    const outcome = await indexStep({ source, store, config });
    steps.push(outcome);
    if (!outcome.ok || outcome.status === 'idle') break;
  }
  const events = await store.listEvents();
  const snapshots = await store.listSnapshots();
  const ledger = buildLedger({ config, cursor: await store.readCursor(), events, snapshots, leaves: await store.listLeaves() });

  check('indexer reached idle', steps[steps.length - 1]?.status === 'idle', JSON.stringify(steps.map(step => step.status)));
  for (const record of epochRecords) {
    const row = ledger.protocols[0]?.contributions.find(entry => entry.epochId === record.epochId);
    check(`epoch ${record.epochId} contribution in the ledger equals the collector`, row?.amountAtoms === record.contributionAtoms, `${row?.amountAtoms} vs ${record.contributionAtoms}`);
    for (const proposal of record.proposals) {
      const root = ledger.roots.find(entry => entry.rootId === proposal.rootId);
      check(`root ${proposal.rootId} confirmed and fully claimed`, root?.status === 'confirmed' && root.claimedAtoms === proposal.total && root.fundedAtoms === proposal.total, `${root?.status} claimed ${root?.claimedAtoms} of ${proposal.total}`);
    }
  }
  const liability = await read<bigint>(distributor, artifacts.distributor.abi, 'liability');
  check('distributor liability is zero after every claim', liability === BigInt(0), liability.toString());
  check('ledger payables equal the distributor liability', ledger.treasury.payablesAtoms === liability.toString(), ledger.treasury.payablesAtoms);
  const vaultBalance = await read<bigint>(unit, artifacts.unit.abi, 'balanceOf', [vault]);
  check('ledger vault balance equals the chain', ledger.treasury.balances[0]?.amountAtoms === vaultBalance.toString(), `${ledger.treasury.balances[0]?.amountAtoms} vs ${vaultBalance}`);
  const recorded = epochRecords.reduce((sum, record) => sum + BigInt(record.contributionAtoms), BigInt(0));
  check('recorded revenue equals the sum of the three contributions', ledger.treasury.recordedRevenue[0]?.amountAtoms === recorded.toString(), `${ledger.treasury.recordedRevenue[0]?.amountAtoms}`);
  const releasedExpected = epochRecords.flatMap(record => record.proposals).reduce((sum, proposal) => sum + BigInt(proposal.total), BigInt(0));
  check('reserve released equals the confirmed totals', ledger.treasury.rewardReserve.releasedAtoms === releasedExpected.toString(), ledger.treasury.rewardReserve.releasedAtoms);
  check('reserve balance equals inventory minus released', ledger.treasury.rewardReserve.balanceAtoms === (P.rewardReserve - releasedExpected).toString(), String(ledger.treasury.rewardReserve.balanceAtoms));
  check('complete supply equals the genesis supply', ledger.treasury.supply?.completeSupplyAtoms === P.genesisSupply.toString(), String(ledger.treasury.supply?.completeSupplyAtoms));
  check('current epoch is 4 after three closed epochs', ledger.currentEpoch === 4, String(ledger.currentEpoch));
  check('epochs 1 to 3 are closed in the ledger', ledger.epochs.filter(epoch => epoch.status === 'closed').map(epoch => epoch.epochId).join(',') === '1,2,3', ledger.epochs.map(epoch => `${epoch.epochId}:${epoch.status}`).join(' '));
  for (const who of ['alice', 'bob', 'carol', 'operator'] as const) {
    const mine = walletDistributions(ledger, accounts[who].address);
    const claimed = mine.leaves.every(leaf => leaf.status === 'claimed');
    const balance = await potBalance(accounts[who].address);
    check(`${who}: every leaf claimed and the balance equals the claimed sum`, claimed && mine.leaves.length > 0 && balance === BigInt(mine.claimedAtoms), `${mine.leaves.length} leaves, balance ${balance}, claimed ${mine.claimedAtoms}`);
  }
  const symbols = { play: 'PLAY', pot: 'POT' };
  const overview = overviewView(ledger, symbols);
  const treasury = treasuryView(ledger, symbols);
  const distributions = distributionsView(ledger, symbols);
  check('the three views render from the ledger', overview.state === 'ready' && treasury.state === 'ready' && distributions.state === 'ready', `${overview.state} ${treasury.state} ${distributions.state}`);
  if (overview.state === 'ready') check('the overview lists Dailypot first with its contribution rate', overview.dapps[0]?.name === 'Dailypot' && overview.dapps[0]?.contributionRate === '15.00%', JSON.stringify(overview.dapps[0]));

  return Object.freeze({
    mode: 'local-anvil', executionKind: 'no-funds-rehearsal', chainId, rpcUrl: options.rpcUrl,
    contracts, accounts: Object.fromEntries(names.map(name => [name, accounts[name].address])),
    epochs: epochRecords, indexer: { steps, events: events.length, snapshots: snapshots.length }, ledgerChecks, ledger,
    views: { overview: overview.state, treasury: treasury.state, distributions: distributions.state },
    status: failures.length ? 'failed' : 'passed', failures,
  });
}

/** Recomputes the epoch with the independent Python engine; skipped (not failed) when python3 is not installed. */
export function pythonReplay(script: string, snapshot: EpochSnapshot, engine: EpochRewards): EpochRecord['replay'] {
  const directory = join(tmpdir(), 'playpot-rehearsal');
  const file = join(directory, `pol-replay-${process.pid}-${snapshot.epochId}.json`);
  let matches = false;
  let roots: { rootId: number; merkleRoot: string }[] = [];
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, JSON.stringify(snapshot));
    const run = spawnSync('python3', [script, file], { encoding: 'utf8' });
    unlinkSync(file);
    if (run.status !== 0) return { checked: false, matches: false, roots: [] };
    const parsed = JSON.parse(run.stdout) as { snapshotHash: string; eAppAtoms: string; roots: { rootId: number; merkleRoot: string; totalAtoms: string }[] };
    roots = parsed.roots.map(root => ({ rootId: root.rootId, merkleRoot: root.merkleRoot }));
    matches = parsed.snapshotHash === engine.snapshotHash && parsed.eAppAtoms === engine.eAppAtoms && parsed.roots.length === engine.roots.length
      && parsed.roots.every((root, index) => root.merkleRoot === engine.roots[index].merkleRoot && root.totalAtoms === engine.roots[index].totalAtoms);
    return { checked: true, matches, roots };
  } catch {
    return { checked: false, matches: false, roots: [] };
  }
}

/** Markdown report of a rehearsal for the evidence folder. */
export function renderRehearsalReport(summary: RehearsalSummary): string {
  const lines = [
    `# K1-8 local rehearsal (${summary.mode}, ${summary.executionKind})`,
    '',
    `- Chain id: ${summary.chainId} (local Anvil; illustrative parameters, not decisions)`,
    `- Status: ${summary.status}${summary.failures.length ? ` (${summary.failures.length} failures)` : ''}`,
    `- Indexer: ${summary.indexer.steps.map(step => step.status).join(' -> ')}; ${summary.indexer.events} events, ${summary.indexer.snapshots} snapshots`,
    '',
    '## Contracts',
    '',
    '| Contract | Address |', '| --- | --- |',
    ...Object.entries(summary.contracts).map(([name, address]) => `| ${name} | ${address} |`),
    '',
    '## Epochs',
    '',
    '| Epoch | Blocks | Contribution (atoms) | E_app (atoms) | Binding | Roots | Claims | Python replay |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...summary.epochs.map(epoch => `| ${epoch.epochId} | ${epoch.blockRange.fromBlock}-${epoch.blockRange.toBlock} | ${epoch.contributionAtoms} | ${epoch.engine.eAppAtoms} | ${epoch.engine.bindingTerm} | ${epoch.proposals.map(p => `#${p.rootId} (${p.bucket === 3 ? 'LaunchApp' : 'App'}) ${p.total}`).join('; ')} | ${epoch.claims.length} | ${epoch.replay.checked ? (epoch.replay.matches ? 'matches' : 'MISMATCH') : 'skipped'} |`),
    '',
    '## Roots and transactions',
    '',
    '| Root | Epoch | Bucket | Total (atoms) | Merkle root | propose tx | confirm tx |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...summary.epochs.flatMap(epoch => epoch.proposals.map(p => `| ${p.rootId} | ${epoch.epochId} | ${p.bucket === 3 ? 'LaunchApp' : 'App'} | ${p.total} | ${epoch.engine.roots.find(r => r.rootId === p.rootId)?.merkleRoot} | ${p.proposeTx} | ${p.confirmTx} |`)),
    '',
    '## Claims',
    '',
    '| Epoch | Root | Leaf | Beneficiary | Amount (atoms) | tx |', '| --- | --- | --- | --- | --- | --- |',
    ...summary.epochs.flatMap(epoch => epoch.claims.map(c => `| ${epoch.epochId} | ${c.rootId} | ${c.allocationId} | ${c.beneficiary} | ${c.amountAtoms} | ${c.tx} |`)),
    '',
    '## Ledger checks',
    '',
    '| Check | Result | Detail |', '| --- | --- | --- |',
    ...summary.ledgerChecks.map(check => `| ${check.check} | ${check.ok ? 'ok' : 'FAILED'} | ${check.detail.replace(/\|/g, '/')} |`),
    '',
  ];
  return lines.join('\n');
}
