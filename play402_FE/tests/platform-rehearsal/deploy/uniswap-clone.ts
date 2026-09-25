/**
 * The Uniswap V3 deployment of Robinhood Chain mainnet (4663), copied onto a local anvil at the same addresses: the
 * factory, the position manager, SwapRouter02 and WETH9, each with its runtime code and the storage its constructor
 * wrote. The venue's immutables name one another by address, so they work unchanged; the pool bytecode the factory
 * deploys is inside the factory's own code, so new pools are the real thing too.
 *
 * Anvil cannot fork this chain (forge's in-process fork can, which is what the Solidity fork tests use); a
 * rehearsal that runs the operator's own TypeScript against a real venue needs a node, and this gives it one.
 * The code is Uniswap's, read from chain 4663 at run time and never written into this repository.
 */
import { keccak256, encodeAbiParameters, pad, toHex, type Address, type Hex } from 'viem';

export const ROBINHOOD_V3 = Object.freeze({
  factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa' as Address,
  positionManager: '0x73991a25c818bf1f1128deaab1492d45638de0d3' as Address,
  router: '0xcaf681a66d020601342297493863e78c959e5cb2' as Address,
  weth: '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Address,
});

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await response.json() as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as Hex;
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103' as Hex;

/** The factory's fee-tier mapping lives in slot 4 (read on chain 4663: `feeAmountTickSpacing[3000]` is there). */
function feeTierSlot(fee: number): Hex {
  return keccak256(encodeAbiParameters([{ type: 'uint24' }, { type: 'uint256' }], [fee, BigInt(4)]));
}

/** Copies code and the constructor-written storage of each contract from `source` onto the anvil at `target`. */
export async function cloneUniswapV3(source: string, target: string): Promise<void> {
  const slots: Readonly<Record<string, readonly Hex[]>> = {
    // owner, and the four enabled fee tiers.
    [ROBINHOOD_V3.factory]: [pad(toHex(3)), ...[100, 500, 3000, 10000].map(feeTierSlot)],
    // name and symbol (6, 7) and the packed next position and pool ids (13); the rest of 0..16 is copied as it is.
    [ROBINHOOD_V3.positionManager]: Array.from({ length: 17 }, (_, i) => pad(toHex(i))),
    // amountInCached, initialised to the maximum by the constructor.
    [ROBINHOOD_V3.router]: [pad(toHex(0)), pad(toHex(1)), pad(toHex(2))],
    // WETH on chain 4663 is an upgradeable proxy: the EIP-1967 implementation and admin slots, and the low slots an
    // OpenZeppelin v4 token keeps its initialiser flag, name and symbol in.
    [ROBINHOOD_V3.weth]: [IMPLEMENTATION_SLOT, ADMIN_SLOT, ...Array.from({ length: 128 }, (_, i) => pad(toHex(i)))],
  };
  // A proxy's implementation is code too: copied to its own address, which the proxy's slot names.
  const implementation = `0x${(await rpc<Hex>(source, 'eth_getStorageAt', [ROBINHOOD_V3.weth, IMPLEMENTATION_SLOT, 'latest'])).slice(-40)}` as Address;
  if (BigInt(implementation) !== BigInt(0)) {
    await rpc(target, 'anvil_setCode', [implementation, await rpc<Hex>(source, 'eth_getCode', [implementation, 'latest'])]);
  }
  for (const [address, list] of Object.entries(slots)) {
    const code = await rpc<Hex>(source, 'eth_getCode', [address, 'latest']);
    if (!code || code === '0x') throw new Error(`${address} has no code on the source chain`);
    await rpc(target, 'anvil_setCode', [address, code]);
    for (const slot of list) {
      const value = await rpc<Hex>(source, 'eth_getStorageAt', [address, slot, 'latest']);
      if (BigInt(value) !== BigInt(0)) await rpc(target, 'anvil_setStorageAt', [address, slot, pad(value)]);
    }
  }
}
