/**
 * Executing a plan against a chain, and proving afterwards that the chain holds exactly what the plan says.
 *
 * Execution is resumable and refuses to improvise:
 * - every transaction is simulated before it is sent, so a constructor that would revert never burns a nonce;
 * - a deployment is sent only when the deployer's nonce is the one the plan predicted its address from, and the
 *   mined address is compared with the prediction (a mismatch stops the run: later constructors name that address);
 * - the transaction hash is written to the state file before the receipt is awaited, so a crash leaves a record to
 *   resume from rather than a second deployment.
 *
 * Verification reads, never trusts: code at every address, every child at its predicted address, the named getters,
 * and for every role of every contract the exact set of holders, rebuilt from the chain's RoleGranted and
 * RoleRevoked events. The deployer must appear in none of them.
 *
 * No key is generated, stored or printed here. Keys arrive as arguments from the caller's environment.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  createPublicClient, createWalletClient, decodeEventLog, defineChain, encodeDeployData, encodeFunctionData, encodePacked, http, parseAbi, parseAbiItem,
  type Abi, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from 'viem';
import { planHash, serializePlan, type Plan } from './plan';
import { executeCalldata, governanceBatch, scheduleCalldata, timelockAbi, type Batch } from './timelock';

export type Artifacts = Readonly<{ abi: (artifact: string) => Abi; bytecode: (artifact: string) => Hex }>;

/** Reads `x402/out/<Name>.sol/<Name>.json`, the build the tests and rehearsals used. */
export function loadArtifacts(outDir: string): Artifacts {
  const cache = new Map<string, { abi: Abi; bytecode: Hex }>();
  const load = (name: string) => {
    let found = cache.get(name);
    if (!found) {
      const json = JSON.parse(readFileSync(`${outDir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
      found = { abi: json.abi, bytecode: json.bytecode.object };
      cache.set(name, found);
    }
    return found;
  };
  return { abi: name => load(name).abi, bytecode: name => load(name).bytecode };
}

type TxRecord = { hash: Hex; status: 'sent' | 'mined'; block?: number; gasUsed?: string };

export type DeployState = {
  planHash: Hex;
  chainId: number;
  deployer: Address;
  deployments: Record<string, TxRecord>;
  deployerCalls: Record<string, TxRecord>;
  batch: { operationId: Hex; schedule?: TxRecord; execute?: TxRecord; readyAt?: number } | null;
  firstBlock: number | null;
};

export function readState(file: string, plan: Plan): DeployState {
  const fresh: DeployState = { planHash: planHash(plan), chainId: plan.chainId, deployer: plan.deployer, deployments: {}, deployerCalls: {}, batch: null, firstBlock: null };
  if (!existsSync(file)) return fresh;
  const state = JSON.parse(readFileSync(file, 'utf8')) as DeployState;
  if (state.planHash !== fresh.planHash) throw new Error(`${file} belongs to a different plan (${state.planHash}); this plan is ${fresh.planHash}. Refusing to mix them.`);
  return state;
}

function writeState(file: string, state: DeployState): void {
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

export type Connection = Readonly<{ chain: Chain; pub: PublicClient<Transport, Chain>; rpcUrl: string }>;

export function connect(rpcUrl: string, chainId: number): Connection {
  const chain = defineChain({ id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  // cacheTime 0: viem otherwise reuses a block number for a few seconds, and a check made right after a transaction
  // then reads the chain as it was before it (the K1-8 flake had exactly this cause; so did this module's first test).
  const pub = createPublicClient({ chain, cacheTime: 0, pollingInterval: 1_000, transport: http(rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 60_000 }) }) as PublicClient<Transport, Chain>;
  return { chain, pub, rpcUrl };
}

export type Log = (line: string) => void;

const erc20Abi = parseAbi(['function decimals() view returns (uint8)']);

async function hasCode(pub: PublicClient<Transport, Chain>, address: Address): Promise<boolean> {
  const code = await pub.getCode({ address });
  return Boolean(code && code !== '0x');
}

/** What must be true of the chain before the first transaction: the right network, and every outside address real. */
export async function preflight(plan: Plan, connection: Connection, options: Readonly<{ allowEoaSafe?: boolean; unit?: Readonly<{ address: Address; decimals: number }> | null; outside?: readonly Readonly<{ name: string; address: Address }>[] }>): Promise<readonly string[]> {
  const problems: string[] = [];
  const chainId = await connection.pub.getChainId();
  if (chainId !== plan.chainId) problems.push(`the RPC serves chain ${chainId}, the plan is for chain ${plan.chainId}`);
  if (!options.allowEoaSafe && !(await hasCode(connection.pub, plan.addresses.safe))) problems.push(`the Safe ${plan.addresses.safe} has no code on this chain`);
  if (!plan.stages.includes('governance') && !(await hasCode(connection.pub, plan.addresses.timelock))) problems.push(`the Timelock ${plan.addresses.timelock} has no code on this chain`);
  if (options.unit) {
    if (!(await hasCode(connection.pub, options.unit.address))) problems.push(`the settlement asset ${options.unit.address} has no code`);
    else {
      const decimals = Number(await connection.pub.readContract({ address: options.unit.address, abi: erc20Abi, functionName: 'decimals' }));
      if (decimals !== options.unit.decimals) problems.push(`the settlement asset has ${decimals} decimals, the parameters say ${options.unit.decimals}`);
    }
  }
  for (const item of options.outside ?? []) if (!(await hasCode(connection.pub, item.address))) problems.push(`${item.name} ${item.address} has no code`);
  for (const [key, address] of Object.entries(plan.addresses)) {
    if (plan.deployments.some(d => d.key === key || d.children.some(c => c.key === key))) continue;
    if (['guardian', 'safe', 'timelock', 'dailypotReceiver', 'unit', 'weth', 'positionManager'].includes(key)) continue;
    if (!(await hasCode(connection.pub, address))) problems.push(`the earlier run's ${key} ${address} has no code`);
  }
  return problems;
}

async function receiptOf(pub: PublicClient<Transport, Chain>, hash: Hex, label: string): Promise<{ block: number; gasUsed: string; contractAddress: Address | null }> {
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (receipt.status !== 'success') throw new Error(`${label} reverted (${hash})`);
  return { block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString(), contractAddress: receipt.contractAddress ? (receipt.contractAddress.toLowerCase() as Address) : null };
}

/**
 * Deploys every contract of the plan and makes the deployer calls. Stops at the first surprise. Returns the state.
 */
export async function deployAndWire(plan: Plan, options: Readonly<{ connection: Connection; account: Account; artifacts: Artifacts; stateFile: string; log?: Log }>): Promise<DeployState> {
  const { pub, chain } = options.connection;
  const say = options.log ?? (() => undefined);
  if (options.account.address.toLowerCase() !== plan.deployer) throw new Error(`the key given is ${options.account.address}, the plan's deployer is ${plan.deployer}`);
  const wallet = createWalletClient({ account: options.account, chain, transport: http(options.connection.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 60_000 }) }) as WalletClient<Transport, Chain, Account>;
  const state = readState(options.stateFile, plan);
  const save = () => writeState(options.stateFile, state);
  save();

  const settle = async (record: TxRecord, label: string) => {
    const r = await receiptOf(pub, record.hash, label);
    record.status = 'mined';
    record.block = r.block;
    record.gasUsed = r.gasUsed;
    if (state.firstBlock === null || r.block < state.firstBlock) state.firstBlock = r.block;
    save();
    return r;
  };

  for (const d of plan.deployments) {
    const record = state.deployments[d.key];
    if (record?.status === 'mined') continue;
    if (record?.status === 'sent') {
      say(`resuming ${d.key}: waiting for ${record.hash}`);
      const r = await settle(record, `deploy ${d.key}`);
      if (r.contractAddress !== d.address) throw new Error(`${d.key} was deployed at ${r.contractAddress}, the plan predicted ${d.address}`);
      continue;
    }
    const nonce = await pub.getTransactionCount({ address: plan.deployer, blockTag: 'pending' });
    if (nonce !== d.nonce) throw new Error(`the deployer's next nonce is ${nonce}, but ${d.key} was planned at nonce ${d.nonce}. Something else was sent from this account; the predicted addresses no longer hold. Stop, and plan again from the current nonce.`);
    const data = encodeDeployData({ abi: options.artifacts.abi(d.artifact), bytecode: options.artifacts.bytecode(d.artifact), args: d.args as unknown[] });
    // A constructor that reverts is found here, before the nonce is spent.
    const gas = await pub.estimateGas({ account: options.account, data });
    const hash = await wallet.sendTransaction({ account: options.account, chain, data, nonce, gas: (gas * BigInt(12)) / BigInt(10) });
    state.deployments[d.key] = { hash, status: 'sent' };
    save();
    say(`deploy ${d.key} (${d.artifact}) nonce ${nonce}: ${hash}`);
    const r = await settle(state.deployments[d.key], `deploy ${d.key}`);
    if (r.contractAddress !== d.address) throw new Error(`${d.key} was deployed at ${r.contractAddress}, the plan predicted ${d.address}`);
    say(`  at ${d.address}, block ${r.block}, gas ${r.gasUsed}`);
  }

  for (const call of plan.deployerCalls) {
    const record = state.deployerCalls[call.key];
    if (record?.status === 'mined') continue;
    if (record?.status === 'sent') {
      await settle(record, call.key);
      continue;
    }
    const abi = options.artifacts.abi(call.artifact);
    const { request } = await pub.simulateContract({ account: options.account, address: call.to, abi, functionName: call.functionName, args: call.args as unknown[] });
    const hash = await wallet.writeContract(request as never);
    state.deployerCalls[call.key] = { hash, status: 'sent' };
    save();
    say(`${call.key}: ${hash}`);
    await settle(state.deployerCalls[call.key], call.key);
  }
  return state;
}

const safeAbi = parseAbi([
  'function nonce() view returns (uint256)',
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);

/** How the schedule reaches the Timelock: a key that is itself the proposer (local chains), or Safe owners' keys (test networks). */
export type Proposer =
  | Readonly<{ kind: 'eoa'; account: Account }>
  | Readonly<{ kind: 'safe-owners'; owners: readonly Account[]; relayer: Account }>;

async function sendThroughSafe(connection: Connection, safe: Address, to: Address, data: Hex, owners: readonly Account[], relayer: Account): Promise<Hex> {
  const { pub, chain } = connection;
  const zero = '0x0000000000000000000000000000000000000000' as Address;
  const [nonce, threshold] = await Promise.all([
    pub.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' }),
    pub.readContract({ address: safe, abi: safeAbi, functionName: 'getThreshold' }),
  ]);
  if (owners.length < Number(threshold)) throw new Error(`the Safe needs ${threshold} signatures, ${owners.length} keys were given`);
  const txHash = await pub.readContract({ address: safe, abi: safeAbi, functionName: 'getTransactionHash', args: [to, BigInt(0), data, 0, BigInt(0), BigInt(0), BigInt(0), zero, zero, nonce] });
  const signing = [...owners].slice(0, Number(threshold)).sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  let signatures: Hex = '0x';
  for (const owner of signing) {
    if (!owner.sign) throw new Error('an owner account cannot sign raw hashes');
    signatures = encodePacked(['bytes', 'bytes'], [signatures, await owner.sign({ hash: txHash })]) as Hex;
  }
  const wallet = createWalletClient({ account: relayer, chain, transport: http(connection.rpcUrl) });
  const hash = await wallet.writeContract({ address: safe, abi: safeAbi, functionName: 'execTransaction', args: [to, BigInt(0), data, 0, BigInt(0), BigInt(0), BigInt(0), zero, zero, signatures], account: relayer, chain });
  return hash;
}

/** Schedules any batch on a Timelock through the given proposer. Idempotent: an already scheduled batch is left alone. */
export async function scheduleOperation(connection: Connection, options: Readonly<{ timelock: Address; safe: Address; batch: Batch; proposer: Proposer; log?: Log }>): Promise<Readonly<{ readyAt: number; hash: Hex | null }>> {
  const { pub, chain } = connection;
  const say = options.log ?? (() => undefined);
  const { batch, timelock } = options;
  const onChain = await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'hashOperationBatch', args: [[...batch.targets], [...batch.values], [...batch.payloads], batch.predecessor, batch.salt] });
  if (onChain !== batch.operationId) throw new Error(`the Timelock hashes this batch to ${onChain}, the tool to ${batch.operationId}`);
  let hash: Hex | null = null;
  if (Number(await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getTimestamp', args: [batch.operationId] })) === 0) {
    const delay = await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getMinDelay' });
    const data = scheduleCalldata(batch, delay);
    if (options.proposer.kind === 'eoa') {
      const wallet = createWalletClient({ account: options.proposer.account, chain, transport: http(connection.rpcUrl) });
      await pub.call({ account: options.proposer.account, to: timelock, data });
      hash = await wallet.sendTransaction({ account: options.proposer.account, chain, to: timelock, data });
    } else {
      hash = await sendThroughSafe(connection, options.safe, timelock, data, options.proposer.owners, options.proposer.relayer);
    }
    await receiptOf(pub, hash, 'schedule the batch');
    say(`scheduled ${batch.calls.length} calls as ${batch.operationId}: ${hash}`);
  }
  const readyAt = Number(await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getTimestamp', args: [batch.operationId] }));
  if (readyAt === 0) throw new Error('the batch is not scheduled (the schedule transaction did not reach the Timelock)');
  return { readyAt, hash };
}

/** Executes a scheduled batch once it is ready. Returns null if it was already executed. */
export async function executeOperation(connection: Connection, options: Readonly<{ timelock: Address; batch: Batch; executor: Account; log?: Log }>): Promise<Readonly<{ hash: Hex; block: number; gasUsed: string }> | null> {
  const { pub, chain } = connection;
  const say = options.log ?? (() => undefined);
  const { batch, timelock } = options;
  if (await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'isOperationDone', args: [batch.operationId] })) return null;
  if (!(await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'isOperationReady', args: [batch.operationId] }))) {
    const at = Number(await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getTimestamp', args: [batch.operationId] }));
    throw new Error(at === 0 ? 'the batch was never scheduled' : `the batch is not ready until ${new Date(at * 1000).toISOString()}`);
  }
  const data = executeCalldata(batch);
  await pub.call({ account: options.executor, to: timelock, data });
  const wallet = createWalletClient({ account: options.executor, chain, transport: http(connection.rpcUrl) });
  const hash = await wallet.sendTransaction({ account: options.executor, chain, to: timelock, data });
  const r = await receiptOf(pub, hash, 'execute the batch');
  say(`executed ${batch.operationId}: ${hash}, gas ${r.gasUsed}`);
  return { hash, block: r.block, gasUsed: r.gasUsed };
}

/** Sends one call from the Safe itself (for a role the Safe holds directly), signed by test owners. Test networks only. */
export async function safeCall(connection: Connection, options: Readonly<{ safe: Address; to: Address; data: Hex; owners: readonly Account[]; relayer: Account }>): Promise<Hex> {
  const hash = await sendThroughSafe(connection, options.safe, options.to, options.data, options.owners, options.relayer);
  await receiptOf(connection.pub, hash, 'the Safe transaction');
  return hash;
}

/** Schedules the plan's governance batch. Returns the batch and when it becomes executable. */
export async function scheduleBatch(plan: Plan, options: Readonly<{ connection: Connection; artifacts: Artifacts; proposer: Proposer; stateFile: string; log?: Log }>): Promise<Readonly<{ batch: Batch; readyAt: number }>> {
  const state = readState(options.stateFile, plan);
  const batch = governanceBatch(plan, options.artifacts.abi);
  const { readyAt, hash } = await scheduleOperation(options.connection, { timelock: plan.addresses.timelock, safe: plan.addresses.safe, batch, proposer: options.proposer, log: options.log });
  state.batch = { ...(state.batch ?? {}), operationId: batch.operationId, readyAt, ...(hash ? { schedule: { hash, status: 'mined' as const } } : {}) };
  writeState(options.stateFile, state);
  return { batch, readyAt };
}

/** Executes the plan's governance batch once it is ready. Anyone may, unless the Timelock restricts executors. */
export async function executeBatch(plan: Plan, options: Readonly<{ connection: Connection; artifacts: Artifacts; executor: Account; stateFile: string; log?: Log }>): Promise<Hex | null> {
  const state = readState(options.stateFile, plan);
  const batch = governanceBatch(plan, options.artifacts.abi);
  const done = await executeOperation(options.connection, { timelock: plan.addresses.timelock, batch, executor: options.executor, log: options.log });
  if (!done) return null;
  state.batch = { ...(state.batch ?? { operationId: batch.operationId }), operationId: batch.operationId, execute: { hash: done.hash, status: 'mined', block: done.block, gasUsed: done.gasUsed } };
  writeState(options.stateFile, state);
  return done.hash;
}

export type VerifyCheck = Readonly<{ check: string; ok: boolean; detail: string }>;

const roleGranted = parseAbiItem('event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)');
const roleRevoked = parseAbiItem('event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)');

function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (typeof a === 'bigint' || typeof b === 'bigint') return BigInt(a as bigint) === BigInt(b as bigint);
  return a === b;
}

/**
 * Proves the deployment: code, children, getters, the exact role table rebuilt from events, the batch done, and a
 * deployer that holds nothing. `fromBlock` is the first block of the deployment (the state file records it).
 */
export async function verifyDeployment(plan: Plan, options: Readonly<{ connection: Connection; artifacts: Artifacts; fromBlock: number; chunk?: number; batchDone?: boolean }>): Promise<readonly VerifyCheck[]> {
  const { pub } = options.connection;
  const checks: VerifyCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) => checks.push(Object.freeze({ check, ok, detail }));

  for (const d of plan.deployments) {
    add(`${d.key} (${d.artifact}) has code`, await hasCode(pub, d.address), d.address);
    for (const child of d.children) add(`${child.key} (${child.artifact}) has code`, await hasCode(pub, child.address), child.address);
  }
  for (const item of plan.checks) {
    try {
      const value = await pub.readContract({ address: item.to, abi: options.artifacts.abi(item.artifact), functionName: item.functionName, args: item.args as unknown[] });
      add(`${item.key}.${item.functionName}: ${item.why}`, same(value, item.expect), `${String(value)} (expected ${String(item.expect)})`);
    } catch (error) {
      add(`${item.key}.${item.functionName}: ${item.why}`, false, `could not be read: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }

  // Rebuild every role's holder set from the chain's own events, in block order.
  const addresses = [...new Set(plan.roles.map(role => role.to))];
  const latest = Number(await pub.getBlockNumber({ cacheTime: 0 }));
  const chunk = options.chunk ?? 5_000;
  const holders = new Map<string, Set<string>>();
  for (let from = options.fromBlock; from <= latest; from += chunk) {
    const to = Math.min(latest, from + chunk - 1);
    const logs = await pub.getLogs({ address: addresses, events: [roleGranted, roleRevoked], fromBlock: BigInt(from), toBlock: BigInt(to) });
    for (const log of logs) {
      const decoded = decodeEventLog({ abi: [roleGranted, roleRevoked], data: log.data, topics: log.topics });
      const args = decoded.args as { role: Hex; account: Address };
      const key = `${log.address.toLowerCase()}/${args.role.toLowerCase()}`;
      const set = holders.get(key) ?? new Set<string>();
      if (decoded.eventName === 'RoleGranted') set.add(args.account.toLowerCase());
      else set.delete(args.account.toLowerCase());
      holders.set(key, set);
    }
  }
  for (const role of plan.roles) {
    const found = [...(holders.get(`${role.to}/${role.roleId.toLowerCase()}`) ?? new Set<string>())].sort();
    const expected = [...role.holders].sort();
    add(`${role.key}.${role.role} is held by exactly the planned accounts`, JSON.stringify(found) === JSON.stringify(expected), `found [${found.join(', ')}], planned [${expected.join(', ')}]`);
  }
  const deployerRoles = [...holders.entries()].filter(([, set]) => set.has(plan.deployer)).map(([key]) => key);
  add('the deployer holds no role on any contract', deployerRoles.length === 0, deployerRoles.length === 0 ? plan.deployer : deployerRoles.join(', '));
  if (options.batchDone !== false && plan.governanceCalls.length > 0) {
    const batch = governanceBatch(plan, options.artifacts.abi);
    const done = await pub.readContract({ address: plan.addresses.timelock, abi: timelockAbi, functionName: 'isOperationDone', args: [batch.operationId] });
    add('the governance batch has been executed', done, batch.operationId);
  }
  return Object.freeze(checks);
}

/** The whole manifest a later stage, the operator and the pages read: addresses, stages, the batch, the plan hash. */
export function manifest(plan: Plan, state: DeployState, checks: readonly VerifyCheck[]) {
  return {
    schemaVersion: 1,
    chainId: plan.chainId,
    label: plan.label,
    stages: plan.stages,
    deployer: plan.deployer,
    planHash: state.planHash,
    addresses: plan.addresses,
    batch: state.batch,
    firstBlock: state.firstBlock,
    verified: { passed: checks.filter(c => c.ok).length, failed: checks.filter(c => !c.ok).length },
    plan: serializePlan(plan),
  };
}

/** Encodes one plan call, for tooling that wants the raw payloads. */
export function encodeCall(artifacts: Artifacts, artifact: string, functionName: string, args: readonly unknown[]): Hex {
  return encodeFunctionData({ abi: artifacts.abi(artifact), functionName, args: args as unknown[] });
}
