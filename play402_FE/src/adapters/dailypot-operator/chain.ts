/**
 * The chain side of the round operator: the reader, and the only place a key is used.
 *
 * What this can sign is four functions on two contracts — `freeze`, `settle`, `payShare` and `sweep` — and
 * every one of them is a function **anybody** may call on a public chain. The key buys gas; it does not buy
 * authority, and losing it is an inconvenience rather than an incident.
 */
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Chain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BUCKETS, type Bucket, type OperatorAction, type OperatorRead, type RoundStatus } from './index';
import type { OperatorChain } from './runner';

/** Exactly what the operator may sign. Nothing here takes an owner, a role or a recipient. */
const ROUNDS_WRITE = parseAbi([
  'function freeze(uint256 roundId)',
  'function settle(uint256 roundId)',
  'function payShare(uint8 bucket)',
]);
const COLLECTOR_WRITE = parseAbi([
  'function sweep(uint256 protocolId, address asset) returns (uint256, uint64)',
]);
const ROUNDS_READ = parseAbi([
  'function currentRoundId() view returns (uint256)',
  'function roundEnd(uint256 roundId) view returns (uint256)',
  'function roundKey(uint256 roundId) view returns (bytes32)',
  'function getRound(uint256 roundId) view returns ((uint8 status, bool jackpotClaimed, address winner, uint64 targetRound, uint256 totalTickets, uint256 jackpot, bytes32 ticketSetDigest, uint256 winningTicket))',
  'function payableShares(uint8 bucket) view returns (uint256)',
]);
// RoundRandomness has no `isFulfilled`: the public `outcomes` mapping is the only reading, and its fourth field says
// whether the beacon has been delivered. (An `isFulfilled` fragment stood here until the first run against the real
// contract, on 2026-09-23, reverted on every read; `dailypot-operator-abi.test.mjs` now compares each fragment with
// the compiled contract.)
const RANDOMNESS_READ = parseAbi([
  'function outcomes(bytes32 roundKey) view returns (bytes32 randomness, uint256 ticketNumber, bool mapped, bool fulfilled)',
]);
const ERC20_READ = parseAbi(['function balanceOf(address owner) view returns (uint256)']);

/** The contract's `Status` enum, in its own order. */
const STATUS: readonly RoundStatus[] = ['open', 'frozen', 'settled', 'unmappable', 'empty'];

export type OperatorConfig = Readonly<{
  chainId: number;
  rpcUrl: string;
  rounds: Address;
  randomness: Address;
  collector: Address;
  receiver: Address;
  asset: Address;
  protocolId: number;
  /** How many rounds back to look for unfinished work. A backlog older than this is a person's problem. */
  lookBack: number;
}>;

function chainOf(config: OperatorConfig): Chain {
  return defineChain({
    id: config.chainId,
    name: `chain ${config.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
}

export function operatorChain(config: OperatorConfig, key: Hex): OperatorChain {
  const chain = chainOf(config);
  const transport = http(config.rpcUrl);
  // cacheTime 0: a step reads, then acts; a block number reused from a few seconds earlier would let it act on a
  // round as it was before its own last transaction.
  const pub = createPublicClient({ chain, transport, cacheTime: 0 });
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain, transport });

  async function read(): Promise<OperatorRead> {
    // The chain's own time, not this machine's: a job runner with a drifting clock must not decide that a
    // round has closed when the chain disagrees.
    const block = await pub.getBlock({ blockTag: 'latest' });
    const chainTime = Number(block.timestamp);
    const current = Number(await pub.readContract({ address: config.rounds, abi: ROUNDS_READ, functionName: 'currentRoundId' }));

    const first = Math.max(1, current - config.lookBack);
    const rounds = [];
    for (let roundId = first; roundId <= current; roundId++) {
      const round = await pub.readContract({ address: config.rounds, abi: ROUNDS_READ, functionName: 'getRound', args: [BigInt(roundId)] });
      const status = STATUS[Number(round.status)];
      // An index the enum does not cover is left as-is so the decision refuses it by name rather than this
      // file guessing which of the five it meant.
      const endsAt = Number(await pub.readContract({ address: config.rounds, abi: ROUNDS_READ, functionName: 'roundEnd', args: [BigInt(roundId)] }));
      let beaconFulfilled = false;
      if (status === 'frozen') {
        const key_ = await pub.readContract({ address: config.rounds, abi: ROUNDS_READ, functionName: 'roundKey', args: [BigInt(roundId)] });
        const outcome = await pub.readContract({ address: config.randomness, abi: RANDOMNESS_READ, functionName: 'outcomes', args: [key_] });
        beaconFulfilled = Boolean(outcome[3]);
      }
      rounds.push({ roundId, status: status ?? (String(Number(round.status)) as RoundStatus), endsAt, beaconFulfilled });
    }

    const payableEntries = await Promise.all(BUCKETS.map(async (bucket, index) => {
      const amount = await pub.readContract({ address: config.rounds, abi: ROUNDS_READ, functionName: 'payableShares', args: [index] });
      return [bucket, (amount as bigint).toString()] as const;
    }));
    const sweepable = await pub.readContract({ address: config.asset, abi: ERC20_READ, functionName: 'balanceOf', args: [config.receiver] });

    return Object.freeze({
      chainTime,
      rounds: Object.freeze(rounds),
      payable: Object.fromEntries(payableEntries) as Readonly<Record<Bucket, string>>,
      sweepable: (sweepable as bigint).toString(),
      protocolId: config.protocolId,
      asset: config.asset,
    });
  }

  async function send(action: OperatorAction): Promise<Readonly<{ hash: string }>> {
    switch (action.kind) {
      case 'freeze':
        return { hash: await wallet.writeContract({ address: config.rounds, abi: ROUNDS_WRITE, functionName: 'freeze', args: [BigInt(action.roundId)], account, chain }) };
      case 'settle':
        return { hash: await wallet.writeContract({ address: config.rounds, abi: ROUNDS_WRITE, functionName: 'settle', args: [BigInt(action.roundId)], account, chain }) };
      case 'payShare':
        return { hash: await wallet.writeContract({ address: config.rounds, abi: ROUNDS_WRITE, functionName: 'payShare', args: [BUCKETS.indexOf(action.bucket)], account, chain }) };
      case 'sweep':
        return { hash: await wallet.writeContract({ address: config.collector, abi: COLLECTOR_WRITE, functionName: 'sweep', args: [BigInt(action.protocolId), action.asset as Address], account, chain }) };
      default:
        // `none` never reaches here: the runner returns before sending. Refusing rather than falling through
        // keeps this switch from growing a silent default if a kind is ever added.
        throw new Error(`the operator will not send "${(action as { kind: string }).kind}"`);
    }
  }

  return Object.freeze({ read, send });
}
