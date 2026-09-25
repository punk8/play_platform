/**
 * Governance stand-ins for a test network (D-K8 rehearsal): a real Safe 3/5 through the canonical Safe factory,
 * and an OpenZeppelin `TimelockController` the Safe proposes to.
 *
 * Why it matters: every K1 contract's admin is "the Timelock" and its confirmer is "the multisig". Until those are
 * real contracts, the roles are held by an EOA and nothing about the handover has been rehearsed. This builds the
 * same shape the main network will use, with throwaway keys, so the role handover and a first Safe-signed
 * Timelock operation can be tried before they matter.
 *
 * The addresses of the Safe contracts are read from the chain, never assumed: the deployment refuses to continue
 * if the singleton, the factory or the fallback handler has no code.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, defineChain, encodeAbiParameters, encodeFunctionData, encodePacked, getContractAddress,
  http, keccak256, parseAbi, parseAbiParameters, type Abi, type Address, type Chain, type Hex,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { readTestnetEnv } from './testnet';

/** Safe 1.4.1, the canonical deployment. Checked for code before anything is sent. */
export const SAFE_141 = Object.freeze({
  proxyFactory: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67' as Address,
  singletonL2: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762' as Address,
  fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99' as Address,
});

const safeSetupAbi = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
]);
const factoryAbi = parseAbi([
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'event ProxyCreation(address indexed proxy, address singleton)',
]);
const safeReadAbi = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);
const timelockAbi = parseAbi([
  'function getMinDelay() view returns (uint256)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function PROPOSER_ROLE() view returns (bytes32)',
  'function EXECUTOR_ROLE() view returns (bytes32)',
  'function CANCELLER_ROLE() view returns (bytes32)',
  'function DEFAULT_ADMIN_ROLE() view returns (bytes32)',
  'function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)',
  'function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable',
  'function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) view returns (bytes32)',
  'function isOperationReady(bytes32 id) view returns (bool)',
  'function isOperationDone(bytes32 id) view returns (bool)',
]);

export type GovernanceParameters = Readonly<{
  /** Signers of the Safe, by index in the governance mnemonic. */
  signerIndexes: readonly number[];
  threshold: number;
  /** The Timelock's minimum delay in seconds. Short on a test network so a rehearsal fits in an afternoon. */
  minDelaySeconds: number;
  saltNonce: bigint;
}>;

export const TESTNET_GOVERNANCE: GovernanceParameters = Object.freeze({
  signerIndexes: [1, 2, 3, 4, 5],
  threshold: 3,
  minDelaySeconds: 3600,
  saltNonce: BigInt(1),
});

export type GovernanceDeployment = Readonly<{
  chainId: number;
  safe: Address;
  timelock: Address;
  guardian: Address;
  signers: readonly Address[];
  threshold: number;
  minDelaySeconds: number;
  safeContracts: typeof SAFE_141;
  transactions: readonly Readonly<{ label: string; hash: Hex; block: number; gasUsed: string }>[];
  checks: readonly Readonly<{ check: string; ok: boolean; detail: string }>[];
}>;

function loadArtifact(dir: string, name: string): Readonly<{ abi: Abi; bytecode: Hex }> {
  const json = JSON.parse(readFileSync(`${dir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

/**
 * Deploys a Safe 3/5 and a Timelock the Safe proposes to, on the network named by the env file.
 * The Timelock is left self-administered: after this, only a Safe-signed, delayed operation changes its roles.
 */
export async function deployTestnetGovernance(options: Readonly<{ envFile: string; parameters?: Partial<GovernanceParameters>; artifactsDir?: string; log?: (line: string) => void }>): Promise<GovernanceDeployment> {
  const env = readTestnetEnv(options.envFile);
  const P: GovernanceParameters = { ...TESTNET_GOVERNANCE, ...(options.parameters ?? {}) };
  const artifactsDir = options.artifactsDir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const say = options.log ?? (() => undefined);
  const values = new Map(readFileSync(options.envFile, 'utf8').split('\n').map(line => {
    const at = line.indexOf('=');
    return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1).trim().replace(/^"(.*)"$/, '$1')] as const : ['', ''] as const;
  }));
  const govMnemonic = values.get('TESTNET_GOV_MNEMONIC');
  if (!govMnemonic || govMnemonic.split(/\s+/).length !== 12) throw new Error('TESTNET_GOV_MNEMONIC is missing from the env file.');

  const chain: Chain = defineChain({
    id: env.chainId, name: env.chainId === 46630 ? 'Robinhood Chain Testnet' : `chain ${env.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
  });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const deployer = privateKeyToAccount(env.deployerKey);
  const wallet = createWalletClient({ account: deployer, chain, transport });
  const signers = P.signerIndexes.map(index => mnemonicToAccount(govMnemonic, { addressIndex: index }));
  const guardian = mnemonicToAccount(govMnemonic, { addressIndex: 6 });
  const transactions: { label: string; hash: Hex; block: number; gasUsed: string }[] = [];
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ check: name, ok, detail });
    say(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
  };
  const receipt = async (hash: Hex, label: string) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
    if (r.status !== 'success') throw new Error(`${label} reverted (${hash})`);
    transactions.push({ label, hash, block: Number(r.blockNumber), gasUsed: r.gasUsed.toString() });
    say(`${label}: block ${r.blockNumber}, gas ${r.gasUsed}, ${hash}`);
    return r;
  };

  // The Safe deployment on this chain is read, never assumed.
  for (const [name, address] of Object.entries(SAFE_141)) {
    const code = await pub.getCode({ address });
    if (!code || code === '0x') throw new Error(`Safe ${name} has no code at ${address} on chain ${env.chainId}.`);
    check(`Safe ${name} is deployed on this chain`, true, `${address}, ${(code.length - 2) / 2} bytes`);
  }

  // 1. The Safe: owners are the five stand-ins, threshold 3, the canonical fallback handler, no payment.
  const initializer = encodeFunctionData({
    abi: safeSetupAbi, functionName: 'setup',
    args: [signers.map(s => s.address), BigInt(P.threshold), '0x0000000000000000000000000000000000000000', '0x', SAFE_141.fallbackHandler, '0x0000000000000000000000000000000000000000', BigInt(0), '0x0000000000000000000000000000000000000000'],
  });
  const createHash = await wallet.writeContract({ address: SAFE_141.proxyFactory, abi: factoryAbi, functionName: 'createProxyWithNonce', args: [SAFE_141.singletonL2, initializer, P.saltNonce], account: deployer, chain });
  const createReceipt = await receipt(createHash, 'create Safe 3/5');
  const creation = createReceipt.logs.find(entry => entry.address.toLowerCase() === SAFE_141.proxyFactory.toLowerCase());
  const safe = (creation ? `0x${creation.topics[1]!.slice(26)}` : '') as Address;
  if (!safe) throw new Error('The factory emitted no ProxyCreation event.');
  const owners = await pub.readContract({ address: safe, abi: safeReadAbi, functionName: 'getOwners' });
  const threshold = await pub.readContract({ address: safe, abi: safeReadAbi, functionName: 'getThreshold' });
  check('the Safe has the five stand-in owners', owners.length === signers.length && owners.every(owner => signers.some(s => s.address.toLowerCase() === owner.toLowerCase())), owners.join(', '));
  check(`the Safe threshold is ${P.threshold}`, Number(threshold) === P.threshold, threshold.toString());

  // 2. The Timelock: the Safe proposes and cancels, anyone executes a ready operation, and it administers itself.
  const artifact = loadArtifact(artifactsDir, 'PlatformTimelock');
  const timelockHash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: [BigInt(P.minDelaySeconds), [safe], ['0x0000000000000000000000000000000000000000'], deployer.address], account: deployer, chain });
  const timelockReceipt = await receipt(timelockHash, 'deploy TimelockController');
  const timelock = timelockReceipt.contractAddress as Address;
  const role = (name: 'PROPOSER_ROLE' | 'EXECUTOR_ROLE' | 'CANCELLER_ROLE' | 'DEFAULT_ADMIN_ROLE') => pub.readContract({ address: timelock, abi: timelockAbi, functionName: name });
  const [proposer, executor, canceller, admin] = await Promise.all([role('PROPOSER_ROLE'), role('EXECUTOR_ROLE'), role('CANCELLER_ROLE'), role('DEFAULT_ADMIN_ROLE')]);
  const has = (r: Hex, account: Address) => pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'hasRole', args: [r, account] });
  check('the Safe proposes to the Timelock', await has(proposer, safe), `${proposer} -> ${safe}`);
  check('the Safe can cancel a scheduled operation', await has(canceller, safe), `${canceller} -> ${safe}`);
  check('anyone may execute a ready operation', await has(executor, '0x0000000000000000000000000000000000000000'), executor);
  check('the minimum delay is set', Number(await pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getMinDelay' })) === P.minDelaySeconds, `${P.minDelaySeconds}s`);

  // 3. The deployer hands the Timelock's own administration to the Timelock and steps out.
  const grantData = encodeFunctionData({ abi: parseAbi(['function grantRole(bytes32 role, address account)']), functionName: 'grantRole', args: [admin, timelock] });
  await receipt(await wallet.sendTransaction({ account: deployer, chain, to: timelock, data: grantData }), 'grant the Timelock its own admin role');
  const renounceData = encodeFunctionData({ abi: parseAbi(['function renounceRole(bytes32 role, address account)']), functionName: 'renounceRole', args: [admin, deployer.address] });
  await receipt(await wallet.sendTransaction({ account: deployer, chain, to: timelock, data: renounceData }), 'deployer renounces the Timelock admin role');
  check('the Timelock administers itself', await has(admin, timelock), timelock);
  check('the deployer holds no role on the Timelock', !(await has(admin, deployer.address)) && !(await has(proposer, deployer.address)), deployer.address);

  return Object.freeze({
    chainId: env.chainId, safe, timelock, guardian: guardian.address, signers: signers.map(s => s.address), threshold: P.threshold,
    minDelaySeconds: P.minDelaySeconds, safeContracts: SAFE_141, transactions, checks,
  });
}

/**
 * Signs a Safe transaction with `threshold` owners and executes it, the way the business side will drive the
 * Timelock later. Signatures are ordered by signer address, as Safe requires.
 */
export async function execThroughSafe(options: Readonly<{ envFile: string; safe: Address; to: Address; data: Hex; parameters?: Partial<GovernanceParameters>; log?: (line: string) => void }>): Promise<Hex> {
  const env = readTestnetEnv(options.envFile);
  const P: GovernanceParameters = { ...TESTNET_GOVERNANCE, ...(options.parameters ?? {}) };
  const govMnemonic = readFileSync(options.envFile, 'utf8').split('\n').find(line => line.startsWith('TESTNET_GOV_MNEMONIC='))?.slice('TESTNET_GOV_MNEMONIC='.length).trim().replace(/^"(.*)"$/, '$1');
  if (!govMnemonic) throw new Error('TESTNET_GOV_MNEMONIC is missing from the env file.');
  const chain: Chain = defineChain({ id: env.chainId, name: `chain ${env.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [env.rpcUrl] } } });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const deployer = privateKeyToAccount(env.deployerKey);
  const wallet = createWalletClient({ account: deployer, chain, transport });
  const say = options.log ?? (() => undefined);
  const nonce = await pub.readContract({ address: options.safe, abi: safeReadAbi, functionName: 'nonce' });
  const zero = '0x0000000000000000000000000000000000000000' as Address;
  const txHash = await pub.readContract({
    address: options.safe, abi: safeReadAbi, functionName: 'getTransactionHash',
    args: [options.to, BigInt(0), options.data, 0, BigInt(0), BigInt(0), BigInt(0), zero, zero, nonce],
  });
  // Safe checks signatures in ascending owner order.
  const signing = P.signerIndexes.slice(0, P.threshold).map(index => mnemonicToAccount(govMnemonic, { addressIndex: index }))
    .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  let signatures: Hex = '0x';
  for (const signer of signing) {
    const signature = await signer.sign({ hash: txHash });
    // Safe wants v + 4 for an eth_sign-style signature; a raw ECDSA signature over the Safe hash keeps v as is.
    signatures = encodePacked(['bytes', 'bytes'], [signatures, signature]) as Hex;
  }
  const hash = await wallet.writeContract({
    address: options.safe, abi: safeReadAbi, functionName: 'execTransaction',
    args: [options.to, BigInt(0), options.data, 0, BigInt(0), BigInt(0), BigInt(0), zero, zero, signatures], account: deployer, chain,
  });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
  if (receipt.status !== 'success') throw new Error(`the Safe transaction reverted (${hash})`);
  say(`Safe ${P.threshold}/${P.signerIndexes.length} executed ${options.to}: ${hash}`);
  return hash;
}

/**
 * The Timelock operation id of a call, exactly as OpenZeppelin's `hashOperation` computes it:
 * `keccak256(abi.encode(target, value, data, predecessor, salt))`. It was once `encodePacked`, which gives a
 * different id for the same call; nothing used it then, and `platform-governance.test.mjs` now pins the encoding.
 */
export function timelockOperationId(target: Address, data: Hex, salt: Hex, value: bigint = BigInt(0), predecessor: Hex = `0x${'00'.repeat(32)}` as Hex): Hex {
  return keccak256(encodeAbiParameters(parseAbiParameters('address, uint256, bytes, bytes32, bytes32'), [target, value, data, predecessor, salt]));
}

export { timelockAbi, safeReadAbi };

const NO_PREDECESSOR = `0x${'00'.repeat(32)}` as Hex;

/**
 * The first real governance operation: the Safe signs, the Timelock schedules, and after the delay anyone
 * executes. `salt` makes the operation id unique. Returns what the chain says at each step.
 */
export async function rehearseTimelockOperation(options: Readonly<{
  envFile: string; safe: Address; timelock: Address; target: Address; data: Hex; salt: Hex;
  execute?: boolean; parameters?: Partial<GovernanceParameters>; log?: (line: string) => void;
}>): Promise<Readonly<{ operationId: Hex; scheduleTx: Hex | null; executeTx: Hex | null; ready: boolean; done: boolean; readyAt: number | null }>> {
  const env = readTestnetEnv(options.envFile);
  const P: GovernanceParameters = { ...TESTNET_GOVERNANCE, ...(options.parameters ?? {}) };
  const chain: Chain = defineChain({ id: env.chainId, name: `chain ${env.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [env.rpcUrl] } } });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  const say = options.log ?? (() => undefined);
  const operationId = await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'hashOperation', args: [options.target, BigInt(0), options.data, NO_PREDECESSOR, options.salt] });
  const done = await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'isOperationDone', args: [operationId] });
  let ready = await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'isOperationReady', args: [operationId] });
  const timestampAbi = parseAbi(['function getTimestamp(bytes32 id) view returns (uint256)']);
  let scheduleTx: Hex | null = null;
  const scheduled = Number(await pub.readContract({ address: options.timelock, abi: timestampAbi, functionName: 'getTimestamp', args: [operationId] }));
  if (scheduled === 0) {
    const delay = await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'getMinDelay' });
    const data = encodeFunctionData({ abi: timelockAbi, functionName: 'schedule', args: [options.target, BigInt(0), options.data, NO_PREDECESSOR, options.salt, delay] });
    scheduleTx = await execThroughSafe({ envFile: options.envFile, safe: options.safe, to: options.timelock, data, parameters: P, log: say });
    say(`scheduled operation ${operationId}; ready in ${delay}s`);
  } else {
    say(`operation ${operationId} was already scheduled (ready at ${scheduled})`);
  }
  const readyAt = Number(await pub.readContract({ address: options.timelock, abi: timestampAbi, functionName: 'getTimestamp', args: [operationId] }));
  ready = await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'isOperationReady', args: [operationId] });
  let executeTx: Hex | null = null;
  if (options.execute && ready) {
    // Execution is permissionless: this uses the deployer, but any address could send it.
    const deployer = privateKeyToAccount(env.deployerKey);
    const wallet = createWalletClient({ account: deployer, chain, transport });
    executeTx = await wallet.writeContract({ address: options.timelock, abi: timelockAbi, functionName: 'execute', args: [options.target, BigInt(0), options.data, NO_PREDECESSOR, options.salt], account: deployer, chain });
    const receipt = await pub.waitForTransactionReceipt({ hash: executeTx, timeout: 180000 });
    if (receipt.status !== 'success') throw new Error(`the Timelock execution reverted (${executeTx})`);
    say(`executed operation ${operationId}: ${executeTx}`);
  }
  return Object.freeze({
    operationId, scheduleTx, executeTx, ready,
    done: await pub.readContract({ address: options.timelock, abi: timelockAbi, functionName: 'isOperationDone', args: [operationId] }) || done,
    readyAt: readyAt || null,
  });
}

/** Deterministic address of the next contract the deployer creates, for a plan that must name it in advance. */
export function nextAddress(deployer: Address, nonce: number): Address {
  return getContractAddress({ from: deployer, nonce: BigInt(nonce) }).toLowerCase() as Address;
}
