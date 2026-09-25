/**
 * Deploying and proving one Stock Token instrument: the three contracts `instrument.ts` plans, sent in their planned
 * nonces, and every cross-reference between them and the platform read back from the chain.
 */
import { createWalletClient, http, parseAbi, type Account, type Address, type Hex } from 'viem';
import type { Artifacts, Connection } from './chain';
import type { InstrumentParams, InstrumentPlan } from './instrument';

export type InstrumentCheck = Readonly<{ check: string; ok: boolean; detail: string }>;

/** Sends the three deployments in order. Refuses before sending anything if the deployer's nonce is not the plan's. */
export async function deployInstrument(
  plan: InstrumentPlan,
  options: Readonly<{ connection: Connection; account: Account; artifacts: Artifacts; log?: (line: string) => void }>,
): Promise<readonly Readonly<{ key: string; address: Address; hash: Hex }>[]> {
  const { connection, account, artifacts } = options;
  if (account.address.toLowerCase() !== plan.deployer) throw new Error(`the key is ${account.address}, the plan was made for ${plan.deployer}`);
  const chainId = await connection.pub.getChainId();
  if (chainId !== plan.chainId) throw new Error(`connected to chain ${chainId}, the plan is for ${plan.chainId}`);
  const wallet = createWalletClient({ account, chain: connection.chain, transport: http(connection.rpcUrl) });
  const sent: { key: string; address: Address; hash: Hex }[] = [];
  for (const d of plan.deployments) {
    const nonce = await connection.pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
    if (nonce !== d.nonce) throw new Error(`the deployer's next nonce is ${nonce}, but ${d.key} was planned at nonce ${d.nonce}; its address would be wrong`);
    const hash = await wallet.deployContract({ abi: artifacts.abi(d.artifact), bytecode: artifacts.bytecode(d.artifact), args: d.args as unknown[], account, chain: connection.chain, nonce });
    const receipt = await connection.pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || receipt.contractAddress?.toLowerCase() !== d.address) {
      throw new Error(`${d.key} did not deploy to ${d.address} (${receipt.status}, ${receipt.contractAddress})`);
    }
    options.log?.(`deployed ${d.key} (${d.artifact}) at ${d.address}: ${hash}`);
    sent.push({ key: d.key, address: d.address, hash });
  }
  return sent;
}

/** Reads every link back: code at each address, the three contracts naming each other, and the platform they serve. */
export async function verifyInstrument(
  plan: InstrumentPlan,
  params: InstrumentParams,
  platform: Readonly<Record<string, string>>,
  connection: Connection,
): Promise<readonly InstrumentCheck[]> {
  const checks: InstrumentCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) => checks.push({ check, ok, detail });
  const address = (key: string) => plan.deployments.find(d => d.key === key)!.address;
  const read = async (to: Address, signature: string, functionName: string): Promise<unknown> =>
    connection.pub.readContract({ address: to, abi: parseAbi([signature]), functionName }).catch((error: unknown) => `unreadable: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

  for (const d of plan.deployments) {
    const code = await connection.pub.getCode({ address: d.address });
    add(`${d.key} has code`, Boolean(code && code !== '0x'), d.address);
  }
  const oracle = address('stockOracle');
  const venue = address('stockVenue');
  const adapter = address('stockAdapter');
  const pairs: readonly [string, Address, string, string, string][] = [
    ['the oracle reads the named token', oracle, 'function TOKEN() view returns (address)', 'TOKEN', params.token],
    ['the oracle reads the named feed', oracle, 'function FEED() view returns (address)', 'FEED', params.feed],
    ['the oracle prices in the settlement asset', oracle, 'function UNIT() view returns (address)', 'UNIT', platform.unit],
    ['the venue answers only to this adapter', venue, 'function ADAPTER() view returns (address)', 'ADAPTER', adapter],
    ['the venue prices through this oracle', venue, 'function ORACLE() view returns (address)', 'ORACLE', oracle],
    ['the venue trades on the platform’s router', venue, 'function ROUTER() view returns (address)', 'ROUTER', platform.swapRouter],
    ['the adapter answers only to the strategy manager', adapter, 'function MANAGER() view returns (address)', 'MANAGER', platform.strategy],
    ['the adapter uses this venue', adapter, 'function VENUE() view returns (address)', 'VENUE', venue],
    ['the adapter reports from this oracle', adapter, 'function ORACLE() view returns (address)', 'ORACLE', oracle],
  ];
  for (const [check, to, signature, fn, expected] of pairs) {
    const value = await read(to, signature, fn);
    add(check, same(value, expected), `${String(value)} (expected ${expected})`);
  }
  const underlying = await read(adapter, 'function underlying() view returns (bytes32)', 'underlying');
  add('the adapter declares the planned underlying', same(underlying, plan.underlyingId), `${String(underlying)} (expected ${plan.underlyingId})`);
  const debt = await read(adapter, 'function debtValue() view returns (uint256)', 'debtValue');
  add('the adapter carries no debt', debt === BigInt(0), String(debt));
  const multiplier = await read(oracle, 'function corporateMultiplier() view returns (uint256, bool)', 'corporateMultiplier');
  add('the feed price already contains the multiplier, so nothing is left to apply', Array.isArray(multiplier) && multiplier[0] === BigInt(10) ** BigInt(18) && multiplier[1] === true, String(multiplier));
  return checks;
}
