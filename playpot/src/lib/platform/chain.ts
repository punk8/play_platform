import { defineChain, type Chain } from 'viem';

/**
 * Robinhood Chain (Arbitrum Orbit, gas in ETH). Ids, public RPCs and explorers were checked against the public
 * documentation on 2026-09-17 (PLATFORM-CHAIN-CHECKLIST.md); production deployments set their own RPC URL.
 */
const KNOWN: Record<number, { name: string; rpc: string; explorer: string; testnet: boolean }> = {
  4663: { name: 'Robinhood Chain', rpc: 'https://rpc.mainnet.chain.robinhood.com', explorer: 'https://robinhoodchain.blockscout.com', testnet: false },
  46630: { name: 'Robinhood Chain Testnet', rpc: 'https://rpc.testnet.chain.robinhood.com', explorer: 'https://explorer.testnet.chain.robinhood.com', testnet: true },
};

export function robinhoodChain(chainId: number, rpcUrl?: string, explorerUrl?: string): Chain {
  const known = KNOWN[chainId];
  return defineChain({
    id: chainId,
    name: known?.name ?? `Chain ${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl || known?.rpc || ''] } },
    blockExplorers: { default: { name: 'Explorer', url: explorerUrl || known?.explorer || '' } },
    testnet: known?.testnet ?? true,
  });
}

/** How a node behind a load-balanced RPC says it has not reached a block it was asked about. */
export function isLagging(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${(error as { details?: string }).details ?? ''}` : String(error);
  return /missing or invalid parameters|header not found|unknown block|block not found/i.test(text);
}

const PATIENT = new Set(['readContract', 'getBlock', 'getBalance', 'getLogs', 'call', 'multicall', 'getBlockNumber']);

/**
 * A read client that asks again when a node has not reached the block yet. The server-side pages read at one pinned
 * block so each page is consistent, and a load-balanced public RPC can route such a read to a node that is a block
 * or two behind; that node answers with an error (on Robinhood testnet, "Missing or invalid parameters"), and the page
 * used to say the chain could not be read. Found on the public testnet on 2026-09-23. Any other error, including a
 * contract's revert, is an answer and is not asked again.
 */
export function withLagRetry<C extends object>(client: C, attempts = 8, pauseMs = 400): C {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function' || !PATIENT.has(String(property))) return value;
      if (!wrapped.has(property)) {
        const call = (value as (...args: unknown[]) => Promise<unknown>).bind(target);
        wrapped.set(property, async (...args: unknown[]) => {
          for (let attempt = 1; ; attempt++) {
            try {
              return await call(...args);
            } catch (error) {
              if (!isLagging(error) || attempt >= attempts) throw error;
              await new Promise(resolve => setTimeout(resolve, pauseMs));
            }
          }
        });
      }
      return wrapped.get(property);
    },
  });
}
