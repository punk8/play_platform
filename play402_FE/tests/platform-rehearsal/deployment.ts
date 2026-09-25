/**
 * K1-1 deployment parameters: the decided genesis table (D-K2, plan A) turned into an ordered deployment plan
 * whose addresses are predicted from the deployer's nonce, so the POTToken constructor can name every line at
 * creation, plus a local dry run on Anvil that executes the plan and checks it line by line.
 *
 * The plan is pure (no chain access); the dry run refuses any RPC that is not on the loopback interface and
 * uses the test mnemonic only. Real addresses (Timelock, multisigs, T0, the U asset, the deployer) are pending
 * inputs listed in the manifest; nothing here broadcasts to a public network.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, getContractAddress, http, keccak256, stringToHex, type Abi, type Address, type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { checkGenesisTable, genesisTableHash, type GenesisCheck } from '../platform-sim/genesis-table';

const MNEMONIC = 'test test test test test test test test test test test junk';
const BUCKETS = ['App', 'Stake', 'Launch', 'LaunchApp'] as const;
/** Which contract holds each vault of the genesis table at TGE, and where it goes once stage 2 exists. */
export const VAULT_AT_TGE: Readonly<Record<string, { contract: string; line: string; finalVault: string }>> = Object.freeze({
  SalePOTReserve: { contract: 'GenesisLineEscrow', line: 'sale-principal', finalVault: 'SalePOTReserve (K2-2), forwarded once by the Timelock' },
  MarketLiquidityVault: { contract: 'GenesisLineEscrow', line: 'initial-pol', finalVault: 'MarketLiquidityVault (K2-4), forwarded once by the Timelock' },
  RewardReserve: { contract: 'RewardReserve', line: 'reward-reserve', finalVault: 'RewardReserve (K1-4), final' },
  TeamVesting: { contract: 'GenesisVestingWallet', line: 'team', finalVault: 'GenesisVestingWallet (team), final; beneficiary is the team multisig' },
  EcosystemVesting: { contract: 'GenesisVestingWallet', line: 'ecosystem', finalVault: 'GenesisVestingWallet (ecosystem), final; beneficiary is the ecosystem multisig' },
  TreasuryVault: { contract: 'TreasuryVault', line: 'protocol-inventory', finalVault: 'TreasuryVault (K1-2), final' },
});

export type DeploymentInputs = Readonly<{
  table: unknown;
  deployer: string;
  startNonce: number;
  timelock: string;
  guardian: string;
  publisher: string;
  confirmer: string;
  teamBeneficiary: string;
  ecosystemBeneficiary: string;
  t0: number;
  epochLength: number;
  seasonEpochs: number;
  challengePeriodSeconds: number;
  monthlyCapBps: number;
  unitAsset: string | null;
}>;

export type DeploymentStep = Readonly<{ index: number; nonce: number; name: string; artifact: string; args: readonly unknown[]; address: Address }>;
export type PostDeployCall = Readonly<{ from: 'anyone' | 'timelock'; contract: string; to: Address; functionName: string; args: readonly unknown[] }>;

export type DeploymentPlan = Readonly<{
  check: GenesisCheck;
  deployer: Address;
  startNonce: number;
  steps: readonly DeploymentStep[];
  addresses: Readonly<Record<string, Address>>;
  lines: readonly Readonly<{ id: string; vault: string; contract: string; to: Address; amount: string }>[];
  tableHash: Hex;
  potConstructorArgs: readonly unknown[];
  postDeploy: readonly PostDeployCall[];
  pendingInputs: readonly string[];
}>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function address(value: string, name: string): Address {
  if (!ADDRESS.test(value)) throw new Error(`Invalid ${name} address.`);
  return value.toLowerCase() as Address;
}

function role(name: string): Hex {
  return keccak256(stringToHex(name));
}

function label(text: string): Hex {
  return stringToHex(text, { size: 32 });
}

/** The ordered deployment with every address predicted from the deployer's nonce. */
export function planGenesisDeployment(inputs: DeploymentInputs): DeploymentPlan {
  const check = checkGenesisTable(inputs.table);
  if (!check.ok) throw new Error('The genesis table does not pass its checks.');
  const deployer = address(inputs.deployer, 'deployer');
  const timelock = address(inputs.timelock, 'timelock');
  const guardian = address(inputs.guardian, 'guardian');
  const publisher = address(inputs.publisher, 'publisher');
  const confirmer = address(inputs.confirmer, 'confirmer');
  const teamBeneficiary = address(inputs.teamBeneficiary, 'team beneficiary');
  const ecosystemBeneficiary = address(inputs.ecosystemBeneficiary, 'ecosystem beneficiary');
  if (!Number.isSafeInteger(inputs.startNonce) || inputs.startNonce < 0) throw new Error('Invalid start nonce.');
  const line = (id: string) => {
    const found = check.lines.find(item => item.id === id);
    if (!found) throw new Error(`The table has no ${id} line.`);
    return found;
  };
  const team = line('team');
  const ecosystem = line('ecosystem');
  const reserve = line('reward-reserve');
  if (!team.vesting || !ecosystem.vesting || !reserve.buckets) throw new Error('The table lines lack vesting or buckets.');
  const predicted = (offset: number) => getContractAddress({ from: deployer, nonce: BigInt(inputs.startNonce + offset) }).toLowerCase() as Address;
  const at = {
    epochs: predicted(0), vault: predicted(1), receiverImpl: predicted(2), registry: predicted(3), collector: predicted(4),
    saleEscrow: predicted(5), polEscrow: predicted(6), teamVesting: predicted(7), ecosystemVesting: predicted(8),
    pot: predicted(9), controller: predicted(10), reserve: predicted(11), manager: predicted(12),
  };
  const allocator = getContractAddress({ from: at.pot, nonce: BigInt(1) }).toLowerCase() as Address;
  const distributor = getContractAddress({ from: at.manager, nonce: BigInt(1) }).toLowerCase() as Address;
  const vaultAddresses = {
    SalePOTReserve: at.saleEscrow, MarketLiquidityVault: at.polEscrow, RewardReserve: at.reserve,
    TeamVesting: at.teamVesting, EcosystemVesting: at.ecosystemVesting, TreasuryVault: at.vault,
  };
  const table = genesisTableHash(check, vaultAddresses);
  const potArgs = [
    check.token.name, check.token.symbol, BigInt(check.genesisAtoms), BigInt(check.maxSupplyEffectiveAtoms), timelock,
    table.lines.map(item => ({ to: item.to, amount: BigInt(item.amount) })), table.tableHash,
  ] as const;
  const epoch = BigInt(inputs.epochLength);
  const steps: DeploymentStep[] = [
    { name: 'epochs', artifact: 'EpochManager', args: [BigInt(inputs.t0), epoch, BigInt(inputs.seasonEpochs)] },
    { name: 'vault', artifact: 'TreasuryVault', args: [timelock] },
    { name: 'receiverImpl', artifact: 'RevenueReceiver', args: [] },
    { name: 'registry', artifact: 'ProtocolRegistry', args: [timelock, guardian, at.receiverImpl] },
    { name: 'collector', artifact: 'RevenueCollector', args: [timelock, at.registry, at.epochs, at.vault] },
    { name: 'saleEscrow', artifact: 'GenesisLineEscrow', args: [timelock, label('sale-principal')] },
    { name: 'polEscrow', artifact: 'GenesisLineEscrow', args: [timelock, label('initial-pol')] },
    { name: 'teamVesting', artifact: 'GenesisVestingWallet', args: [label('team'), teamBeneficiary, BigInt(inputs.t0 + team.vesting.cliffEpochs * inputs.epochLength), BigInt(team.vesting.vestingEpochs * inputs.epochLength)] },
    { name: 'ecosystemVesting', artifact: 'GenesisVestingWallet', args: [label('ecosystem'), ecosystemBeneficiary, BigInt(inputs.t0 + ecosystem.vesting.cliffEpochs * inputs.epochLength), BigInt(ecosystem.vesting.vestingEpochs * inputs.epochLength)] },
    { name: 'pot', artifact: 'POTToken', args: potArgs },
    { name: 'controller', artifact: 'CapitalAllocationController', args: [timelock, at.pot, at.epochs, at.vault, BigInt(inputs.monthlyCapBps)] },
    { name: 'reserve', artifact: 'RewardReserve', args: [timelock, at.pot, at.controller] },
    { name: 'manager', artifact: 'RewardRootManager', args: [timelock, guardian, at.controller, at.reserve, BigInt(inputs.challengePeriodSeconds)] },
  ].map((step, index) => ({ index, nonce: inputs.startNonce + index, address: predicted(index), ...step }));
  const postDeploy: PostDeployCall[] = [
    { from: 'anyone', contract: 'GenesisAllocator', to: allocator, functionName: 'distribute', args: [] },
    { from: 'timelock', contract: 'ProtocolRegistry', to: at.registry, functionName: 'setCollector', args: [at.collector] },
    ...(inputs.unitAsset ? [{ from: 'timelock' as const, contract: 'RevenueCollector', to: at.collector, functionName: 'setQualified', args: [address(inputs.unitAsset, 'unit asset'), true] }] : []),
    { from: 'timelock', contract: 'CapitalAllocationController', to: at.controller, functionName: 'grantRole', args: [role('ALLOCATOR_ROLE'), at.manager] },
    { from: 'timelock', contract: 'TreasuryVault', to: at.vault, functionName: 'grantRole', args: [role('ALLOCATOR_ROLE'), at.controller] },
    { from: 'timelock', contract: 'RewardReserve', to: at.reserve, functionName: 'grantRole', args: [role('RELEASER_ROLE'), at.manager] },
    { from: 'timelock', contract: 'RewardRootManager', to: at.manager, functionName: 'grantRole', args: [role('PUBLISHER_ROLE'), publisher] },
    { from: 'timelock', contract: 'RewardRootManager', to: at.manager, functionName: 'grantRole', args: [role('CONFIRMER_ROLE'), confirmer] },
    { from: 'timelock', contract: 'CapitalAllocationController', to: at.controller, functionName: 'setInventoryTotal', args: [BigInt(reserve.amountAtoms)] },
    ...BUCKETS.map((bucket, index) => ({ from: 'timelock' as const, contract: 'CapitalAllocationController', to: at.controller, functionName: 'setBucketBudget', args: [index, BigInt(reserve.buckets![bucket])] })),
  ];
  const pendingInputs = [
    'Timelock address (D-K8): admin of every contract and of the escrows',
    'Guardian address (D-K8)',
    'Publisher key of the reward engine job (SA-D02)',
    'Confirmer multisig (D-K8)',
    'Team beneficiary multisig (D-K2c)',
    'Ecosystem beneficiary multisig (D-K2c)',
    'T0 / TGE timestamp of the epoch calendar (D-K9)',
    ...(inputs.unitAsset ? [] : ['U asset address for the collector (D-K10)']),
    'Deployer wallet, RPC and chain id (card 17)',
  ];
  return Object.freeze({
    check, deployer, startNonce: inputs.startNonce, steps, addresses: { ...at, allocator, distributor }, lines: check.lines.map((item, index) => ({ id: item.id, vault: item.vault, contract: VAULT_AT_TGE[item.vault]?.contract ?? 'unknown', to: table.lines[index].to, amount: table.lines[index].amount })),
    tableHash: table.tableHash, potConstructorArgs: potArgs, postDeploy, pendingInputs,
  });
}

/** JSON-safe copy of a plan (bigints as decimal strings). */
export function serializePlan(plan: DeploymentPlan): unknown {
  return JSON.parse(JSON.stringify(plan, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
}

/** The frozen K1-1 manifest: constants, lines with their TGE-time contracts, the order, and what is still pending. */
export function deploymentManifest(table: unknown, constants: { epochLength: number; seasonEpochs: number; challengePeriodSeconds: number; monthlyCapBps: number }) {
  const check = checkGenesisTable(table);
  if (!check.ok) throw new Error('The genesis table does not pass its checks.');
  return {
    card: 'K1-1',
    status: 'frozen values with pending addresses',
    decidedOn: '2026-09-18',
    token: { name: check.token.name, symbol: check.token.symbol, decimals: check.token.decimals, genesisSupplyAtoms: check.genesisAtoms, maxSupplyEffectiveAtoms: check.maxSupplyEffectiveAtoms, bondRoomAtoms: check.bondRoomAtoms },
    lines: check.lines.map(item => ({ id: item.id, label: item.label, amountAtoms: item.amountAtoms, shareBps: item.shareBps, vault: item.vault, atTge: VAULT_AT_TGE[item.vault] ?? null, vesting: item.vesting, buckets: item.buckets })),
    monthlyCapAtoms: check.monthlyCapAtoms,
    constants,
    deploymentOrder: ['EpochManager', 'TreasuryVault', 'RevenueReceiver (implementation)', 'ProtocolRegistry', 'RevenueCollector', 'GenesisLineEscrow (sale-principal)', 'GenesisLineEscrow (initial-pol)', 'GenesisVestingWallet (team)', 'GenesisVestingWallet (ecosystem)', 'POTToken (creates GenesisAllocator)', 'CapitalAllocationController', 'RewardReserve', 'RewardRootManager (creates RewardDistributor)'],
    afterDeployment: ['GenesisAllocator.distribute()', 'ProtocolRegistry.setCollector', 'RevenueCollector.setQualified(U)', 'roles: controller ALLOCATOR to manager, vault ALLOCATOR to controller, reserve RELEASER to manager, manager PUBLISHER and CONFIRMER', 'controller inventory total and the four bucket budgets', 'ProtocolRegistry.register(Dailypot) then DailypotRounds with the receiver as its protocol address'],
    tableHashRule: 'keccak256(abi.encode(Line[])) over the six (to, amount) lines in table order; computed by genesisTableHash once the addresses are known',
    pendingInputs: ['Timelock (D-K8)', 'Guardian (D-K8)', 'Publisher key (SA-D02)', 'Confirmer multisig (D-K8)', 'Team beneficiary multisig (D-K2c)', 'Ecosystem beneficiary multisig (D-K2c)', 'T0 / TGE timestamp (D-K9)', 'U asset address (D-K10)', 'Deployer wallet, RPC, chain id (card 17)'],
  };
}

type Artifact = Readonly<{ abi: Abi; bytecode: Hex }>;

function loadArtifact(dir: string, name: string): Artifact {
  const json = JSON.parse(readFileSync(`${dir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function localOnly(rpcUrl: string): void {
  const url = new URL(rpcUrl);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The dry run only runs against a loopback RPC.');
}

export type DryRunSummary = Readonly<{
  mode: 'local-anvil';
  chainId: number;
  plan: unknown;
  checks: readonly Readonly<{ check: string; ok: boolean; detail: string }>[];
  status: 'passed' | 'failed';
  failures: readonly string[];
}>;

/** Executes the plan on a local Anvil with the test mnemonic and checks every prediction and every balance. */
export async function runGenesisDeploymentDryRun(options: { rpcUrl: string; table: unknown; artifactsDir?: string; t0?: number }): Promise<DryRunSummary> {
  localOnly(options.rpcUrl);
  const artifactsDir = options.artifactsDir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const transport = http(options.rpcUrl);
  const pub = createPublicClient({ chain: foundry, transport });
  const acc = (index: number) => mnemonicToAccount(MNEMONIC, { addressIndex: index });
  const deployer = acc(0);
  const wallet = createWalletClient({ account: deployer, chain: foundry, transport });
  const failures: string[] = [];
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ check: name, ok, detail });
    if (!ok) failures.push(`${name}: ${detail}`);
  };
  async function send(address: Address, abi: Abi, functionName: string, args: readonly unknown[]) {
    const hash = await wallet.writeContract({ address, abi, functionName, args, account: deployer, chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
    return receipt;
  }
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => (await pub.readContract({ address, abi, functionName, args })) as T;

  // A stand-in U asset first, so the collector can be qualified in the same plan.
  const unitArtifact = loadArtifact(artifactsDir, 'MockERC20');
  const unitHash = await wallet.deployContract({ abi: unitArtifact.abi, bytecode: unitArtifact.bytecode, args: ['Unit', 'U', 6], account: deployer, chain: foundry });
  const unit = (await pub.waitForTransactionReceipt({ hash: unitHash })).contractAddress as Address;
  const startNonce = await pub.getTransactionCount({ address: deployer.address });
  const t0 = options.t0 ?? Number((await pub.getBlock()).timestamp) + 3600;
  const plan = planGenesisDeployment({
    table: options.table, deployer: deployer.address, startNonce, timelock: deployer.address, guardian: acc(1).address, publisher: acc(2).address,
    confirmer: acc(3).address, teamBeneficiary: acc(4).address, ecosystemBeneficiary: acc(5).address, t0, epochLength: 30 * 86400, seasonEpochs: 3,
    challengePeriodSeconds: 48 * 3600, monthlyCapBps: 200, unitAsset: unit,
  });
  const artifacts = new Map<string, Artifact>();
  for (const step of plan.steps) {
    if (!artifacts.has(step.artifact)) artifacts.set(step.artifact, loadArtifact(artifactsDir, step.artifact));
    const artifact = artifacts.get(step.artifact)!;
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: step.args as unknown[], account: deployer, chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    const actual = (receipt.contractAddress ?? '0x').toLowerCase();
    check(`step ${step.index} ${step.artifact} lands at the predicted address`, receipt.status === 'success' && actual === step.address, `${actual} vs ${step.address}`);
  }
  const abi = (name: string) => loadArtifact(artifactsDir, name).abi;
  const allocatorAbi = abi('GenesisAllocator');
  const potAbi = abi('POTToken');
  check('the allocator address was predicted', (await read<Address>(plan.addresses.pot, potAbi, 'GENESIS_ALLOCATOR')).toLowerCase() === plan.addresses.allocator, plan.addresses.allocator);
  check('the distributor address was predicted', (await read<Address>(plan.addresses.manager, abi('RewardRootManager'), 'DISTRIBUTOR')).toLowerCase() === plan.addresses.distributor, plan.addresses.distributor);
  check('the allocator holds the table hash', (await read<Hex>(plan.addresses.allocator, allocatorAbi, 'TABLE_HASH')) === plan.tableHash, plan.tableHash);
  for (const call of plan.postDeploy) {
    const callAbi = abi(call.contract);
    await send(call.to, callAbi, call.functionName, call.args);
  }
  for (const line of plan.lines) {
    const balance = await read<bigint>(plan.addresses.pot, potAbi, 'balanceOf', [line.to]);
    check(`line ${line.id} received its amount at ${line.contract}`, balance === BigInt(line.amount), `${balance} vs ${line.amount}`);
  }
  check('the allocator is empty after distribution', (await read<bigint>(plan.addresses.pot, potAbi, 'balanceOf', [plan.addresses.allocator])) === BigInt(0), 'allocator balance');
  check('total supply equals the genesis supply', (await read<bigint>(plan.addresses.pot, potAbi, 'totalSupply')) === BigInt(plan.check.genesisAtoms), plan.check.genesisAtoms);
  check('the effective maximum is set', (await read<bigint>(plan.addresses.pot, potAbi, 'maxSupplyEffective')) === BigInt(plan.check.maxSupplyEffectiveAtoms), plan.check.maxSupplyEffectiveAtoms);
  const controllerAbi = abi('CapitalAllocationController');
  const reserveLine = plan.check.lines.find(item => item.id === 'reward-reserve')!;
  check('inventory total equals the reward reserve line', (await read<bigint>(plan.addresses.controller, controllerAbi, 'inventoryTotal')) === BigInt(reserveLine.amountAtoms), reserveLine.amountAtoms);
  for (const [index, bucket] of BUCKETS.entries()) {
    const budget = await read<bigint>(plan.addresses.controller, controllerAbi, 'bucketBudget', [BigInt(index)]);
    check(`bucket ${bucket} budget is set`, budget === BigInt(reserveLine.buckets![bucket]), `${budget} vs ${reserveLine.buckets![bucket]}`);
  }
  check('the manager holds the allocator role on the controller', await read<boolean>(plan.addresses.controller, controllerAbi, 'hasRole', [role('ALLOCATOR_ROLE'), plan.addresses.manager]), 'ALLOCATOR_ROLE');
  check('the manager holds the releaser role on the reserve', await read<boolean>(plan.addresses.reserve, abi('RewardReserve'), 'hasRole', [role('RELEASER_ROLE'), plan.addresses.manager]), 'RELEASER_ROLE');
  check('the collector is set and the U asset qualified', (await read<Address>(plan.addresses.registry, abi('ProtocolRegistry'), 'collector')).toLowerCase() === plan.addresses.collector && (await read<boolean>(plan.addresses.collector, abi('RevenueCollector'), 'qualified', [unit])), 'collector wiring');
  // Stage 2 arrives (simulated): the Timelock forwards the sale principal escrow once to a stand-in vault.
  const escrowAbi = abi('GenesisLineEscrow');
  const standIn = acc(8).address;
  await send(plan.addresses.saleEscrow, escrowAbi, 'forward', [plan.addresses.pot, standIn]);
  const saleLine = plan.lines.find(item => item.id === 'sale-principal')!;
  check('the sale escrow forwarded its whole line', (await read<bigint>(plan.addresses.pot, potAbi, 'balanceOf', [standIn])) === BigInt(saleLine.amount), saleLine.amount);
  let second = false;
  try {
    await send(plan.addresses.saleEscrow, escrowAbi, 'forward', [plan.addresses.pot, standIn]);
  } catch {
    second = true;
  }
  check('a second forward from the same escrow is refused', second, 'AlreadyForwarded');
  const vestingAbi = abi('GenesisVestingWallet');
  const teamLine = plan.check.lines.find(item => item.id === 'team')!;
  const teamStart = t0 + teamLine.vesting!.cliffEpochs * 30 * 86400;
  check('nothing of the team line vests before the cliff', (await read<bigint>(plan.addresses.teamVesting, vestingAbi, 'vestedAmount', [plan.addresses.pot, BigInt(teamStart)])) === BigInt(0), 'at the cliff');
  check('the whole team line vests at the end', (await read<bigint>(plan.addresses.teamVesting, vestingAbi, 'vestedAmount', [plan.addresses.pot, BigInt(teamStart + teamLine.vesting!.vestingEpochs * 30 * 86400)])) === BigInt(teamLine.amountAtoms), teamLine.amountAtoms);
  return Object.freeze({ mode: 'local-anvil', chainId: await pub.getChainId(), plan: serializePlan(plan), checks, status: failures.length ? 'failed' : 'passed', failures });
}

export function renderDryRun(summary: DryRunSummary): string {
  const plan = summary.plan as { steps: { index: number; artifact: string; address: string; nonce: number }[]; lines: { id: string; contract: string; to: string; amount: string }[]; tableHash: string; pendingInputs: string[] };
  return [
    '# K1-1 deployment dry run (local Anvil, test mnemonic, illustrative addresses)',
    '',
    `- Chain id: ${summary.chainId}; status: ${summary.status}`,
    `- Table hash of the plan: ${plan.tableHash}`,
    '',
    '## Steps',
    '',
    '| # | Nonce | Contract | Address |', '| --- | --- | --- | --- |',
    ...plan.steps.map(step => `| ${step.index} | ${step.nonce} | ${step.artifact} | ${step.address} |`),
    '',
    '## Lines',
    '',
    '| Line | Contract at TGE | Address | Amount (atoms) |', '| --- | --- | --- | --- |',
    ...plan.lines.map(line => `| ${line.id} | ${line.contract} | ${line.to} | ${line.amount} |`),
    '',
    '## Checks',
    '',
    '| Check | Result | Detail |', '| --- | --- | --- |',
    ...summary.checks.map(check => `| ${check.check} | ${check.ok ? 'ok' : 'FAILED'} | ${check.detail} |`),
    '',
    '## Pending inputs before a real deployment',
    '',
    ...plan.pendingInputs.map(item => `- ${item}`),
    '',
  ].join('\n');
}
