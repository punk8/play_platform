/**
 * The Timelock side of a deployment: turning the plan's governance calls into one batch operation, and that
 * batch into what the Safe's signers are asked to sign.
 *
 * On a main network nobody here signs for the Safe. The output is a Safe Transaction Builder file the signers
 * import and review: one transaction, `scheduleBatch` on the Timelock, whose payload is every governance call of
 * the plan with its target, function and arguments decoded alongside for the reviewers. After the delay anyone may
 * execute the batch (or only the Safe, if the Timelock was built that way).
 *
 * Pure.
 */
import { encodeFunctionData, encodeAbiParameters, keccak256, parseAbi, parseAbiParameters, type Abi, type Address, type Hex } from 'viem';
import type { Plan } from './plan';

export const timelockAbi = parseAbi([
  'function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)',
  'function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable',
  'function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) view returns (bytes32)',
  'function getMinDelay() view returns (uint256)',
  'function getTimestamp(bytes32 id) view returns (uint256)',
  'function isOperationReady(bytes32 id) view returns (bool)',
  'function isOperationDone(bytes32 id) view returns (bool)',
  'function isOperationPending(bytes32 id) view returns (bool)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
]);

export const NO_PREDECESSOR = `0x${'00'.repeat(32)}` as Hex;

/** The minimum a call needs to be encoded and reviewed; plan calls and proposal calls both have it. */
export type BatchCall = Readonly<{ to: Address; artifact: string; functionName: string; args: readonly unknown[]; target?: string; why?: string }>;

export type Batch = Readonly<{
  targets: readonly Address[];
  values: readonly bigint[];
  payloads: readonly Hex[];
  predecessor: Hex;
  salt: Hex;
  /** `keccak256(abi.encode(targets, values, payloads, predecessor, salt))`, as `hashOperationBatch` computes it. */
  operationId: Hex;
  calls: readonly BatchCall[];
}>;

/** A batch of calls, each encoded against its contract's ABI; an argument the ABI does not accept throws here. */
export function callsBatch(calls: readonly BatchCall[], salt: Hex, abiOf: (artifact: string) => Abi): Batch {
  if (calls.length === 0) throw new Error('A batch needs at least one call.');
  const targets = calls.map(call => call.to);
  const values = calls.map(() => BigInt(0));
  const payloads = calls.map(call => encodeFunctionData({ abi: abiOf(call.artifact), functionName: call.functionName, args: call.args as unknown[] }));
  const operationId = keccak256(encodeAbiParameters(parseAbiParameters('address[], uint256[], bytes[], bytes32, bytes32'), [targets, values, payloads, NO_PREDECESSOR, salt]));
  return Object.freeze({ targets: Object.freeze(targets), values: Object.freeze(values), payloads: Object.freeze(payloads), predecessor: NO_PREDECESSOR, salt, operationId, calls });
}

/** The plan's governance calls as one batch. */
export function governanceBatch(plan: Plan, abiOf: (artifact: string) => Abi): Batch {
  if (plan.governanceCalls.length === 0) throw new Error('This plan has no governance calls.');
  return callsBatch(plan.governanceCalls, plan.salt, abiOf);
}

export function scheduleCalldata(batch: Batch, delay: bigint): Hex {
  return encodeFunctionData({ abi: timelockAbi, functionName: 'scheduleBatch', args: [[...batch.targets], [...batch.values], [...batch.payloads], batch.predecessor, batch.salt, delay] });
}

export function executeCalldata(batch: Batch): Hex {
  return encodeFunctionData({ abi: timelockAbi, functionName: 'executeBatch', args: [[...batch.targets], [...batch.values], [...batch.payloads], batch.predecessor, batch.salt] });
}

function jsonArg(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonArg);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonArg(v)]));
  return value;
}

/**
 * The file the Safe signers import into Safe{Wallet}'s Transaction Builder. It carries the transactions to sign and,
 * for review, every call inside spelled out: contract, function, arguments and why.
 */
export function safeFile(options: Readonly<{ chainId: number; safe: Address; name: string; description: string; transactions: readonly Readonly<{ to: Address; data: Hex }>[]; review: readonly BatchCall[]; payloads: readonly Hex[]; createdAt: number }>) {
  return {
    version: '1.0',
    chainId: String(options.chainId),
    createdAt: options.createdAt,
    meta: { name: options.name, description: options.description, txBuilderVersion: '1.16.5', createdFromSafeAddress: options.safe, createdFromOwnerAddress: '', checksum: '' },
    transactions: options.transactions.map(tx => ({ to: tx.to, value: '0', data: tx.data, contractMethod: null, contractInputsValues: null })),
    review: options.review.map((call, index) => ({
      index,
      contract: `${call.target ?? call.to} (${call.artifact})`,
      to: call.to,
      function: call.functionName,
      args: jsonArg(call.args),
      why: call.why ?? '',
      payload: options.payloads[index],
    })),
  };
}

/** The deployment's governance batch as a Safe file: one transaction, the schedule. */
export function safeTransactionBuilderFile(plan: Plan, batch: Batch, timelock: Address, safe: Address, delay: bigint, createdAt: number) {
  return safeFile({
    chainId: plan.chainId, safe, createdAt,
    name: `Playpot deployment wiring (${plan.stages.join(', ')})`,
    description: `Schedules the governance batch of the deployment plan "${plan.label}" on the Timelock. Operation ${batch.operationId}. After ${delay.toString()} seconds it can be executed.`,
    transactions: [{ to: timelock, data: scheduleCalldata(batch, delay) }],
    review: batch.calls, payloads: batch.payloads,
  });
}
