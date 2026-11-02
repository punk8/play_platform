/** Test-only RPC/wallet fixtures; never imported by application entry points. */
import { vi } from "vitest";
import {
  encode,
  keccak,
  word,
  ZERO,
  type CashPotSnapshot,
  type Rpc,
  type CashPotReader,
} from "../adapters/cashPot";
import type { Eip1193Provider } from "../adapters/wallet";
export const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
export const HASH = `0x${"a".repeat(64)}`;
export const TX = `0x${"b".repeat(64)}`;
export const bytes = (...values: (string | bigint | boolean)[]) =>
  `0x${values.map(word).join("")}`;
export function fixture() {
  const now = Math.floor(Date.now() / 1000);
  const state: CashPotSnapshot = {
    position: address(10),
    chainId: 31337,
    block: "0x10",
    blockHash: HASH,
    timestamp: now,
    observedAt: Date.now(),
    runtimeHash: keccak("0x6000"),
    verifiedRuntime: true,
    owner: address(1),
    registry: address(20),
    adapter: address(30),
    configId: HASH,
    activeConfigId: HASH,
    configHash: HASH,
    entryConfigHash: HASH,
    stateHash: HASH,
    tokens: [address(2), address(3)],
    balances: [10n, 20n],
    walletBalances: [100n, 200n],
    allowances: [0n, 0n],
    entryPaused: false,
    keeper: address(4),
    keeperExpiresAt: 100n,
    pendingPlanHash: ZERO,
    pendingPlanKind: 0n,
    liquidity: 0n,
    lower: -60n,
    upper: 60n,
    admission: true,
    revision: 1n,
    entryAvailable: true,
    performanceFeeBps: 0n,
    keeperBounty: 0n,
    fingerprint: "fresh",
  };
  let account = state.owner,
    chain = "0x7a69",
    sent: Record<string, unknown> = {};
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  const rpc = vi.fn<Rpc>(async (method) => {
    if (method === "eth_call") return "0x";
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_estimateGas") return "0x186a0";
    if (method === "eth_gasPrice") return "0x3b9aca00";
    if (method === "eth_getTransactionReceipt")
      return {
        status: "0x1",
        blockNumber: state.block,
        blockHash: HASH,
        transactionHash: TX,
        from: sent.from,
        to: sent.to,
      };
    if (method === "eth_getTransactionByHash")
      return {
        ...sent,
        input: sent.data,
        hash: TX,
        blockHash: HASH,
        blockNumber: state.block,
      };
    if (method === "eth_getBlockByNumber") return { hash: HASH };
    throw Error(`Unexpected RPC ${method}`);
  });
  const reader: CashPotReader = {
    config: {
      rpcUrl: "http://127.0.0.1:8545",
      position: state.position,
      runtimeHash: state.runtimeHash,
    },
    rpc,
    read: vi.fn(async () => ({ ...state })),
  };
  const request = vi.fn<Eip1193Provider["request"]>(
    async ({ method, params }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [account];
      if (method === "eth_chainId") return chain;
      if (method === "eth_getBlockByNumber") return { hash: HASH };
      if (method === "eth_getCode") return "0x6000";
      if (method === "eth_call") return "0x";
      if (method === "eth_sendTransaction") {
        sent = (params as Record<string, unknown>[])[0];
        return TX;
      }
      throw Error(`Unexpected wallet ${method}`);
    },
  );
  const provider: Eip1193Provider = {
    request,
    on(event, fn) {
      (listeners[event] ??= []).push(fn);
    },
    removeListener(event, fn) {
      listeners[event] = (listeners[event] ?? []).filter((x) => x !== fn);
    },
  };
  return {
    state,
    reader,
    rpc,
    provider,
    request,
    setAccount: (v: string) => {
      account = v;
    },
    setChain: (v: string) => {
      chain = v;
    },
    emit: (event: string) => listeners[event]?.forEach((fn) => fn()),
  };
}
export function readFixture() {
  const f = fixture();
  const c = [
    31337n,
    address(40),
    ...f.state.tokens,
    3000n,
    60n,
    address(0),
    (1n << 256n) - 60n,
    60n,
    address(50),
    address(60),
    address(0),
    address(0),
    HASH,
    HASH,
    HASH,
    ZERO,
    HASH,
    HASH,
    ZERO,
    HASH,
  ];
  const id = keccak(bytes(1n, ...c));
  const configHash = HASH;
  const entryHash = keccak(bytes(2n, 31337n, configHash, id, f.state.adapter));
  const getters: Record<string, string> = {
    "owner()": bytes(f.state.owner),
    "chainId()": bytes(31337n),
    "registry()": bytes(f.state.registry),
    "adapter()": bytes(f.state.adapter),
    "configId()": bytes(id),
    "activeConfigId()": bytes(id),
    "configHash()": bytes(configHash),
    "entryConfigHash()": bytes(entryHash),
    "stateHash()": bytes(HASH),
    "token0()": bytes(f.state.tokens[0]),
    "token1()": bytes(f.state.tokens[1]),
    "entryPaused()": bytes(false),
    "keeper()": bytes(f.state.keeper),
    "keeperExpiresAt()": bytes(100n),
    "pendingPlanHash()": bytes(ZERO),
    "pendingPlanKind()": bytes(0n),
    "performanceFeeBps()": bytes(0n),
    "keeperBounty()": bytes(0n),
    "entryGuard()": bytes(address(50)),
    "balances()": bytes(10n, 20n),
    "positionLiquidity()": bytes(0n),
    "vault()": bytes(f.state.position),
  };
  const rpc = vi.fn<Rpc>(async (method, params) => {
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_getBlockByNumber")
      return {
        number: "0x10",
        hash: HASH,
        timestamp: `0x${BigInt(f.state.timestamp).toString(16)}`,
      };
    if (method === "eth_getCode") return "0x6000";
    if (method === "eth_call") {
      const tx = params[0] as { to: string; data: string };
      if (
        tx.to === f.state.registry &&
        tx.data === encode("admission(bytes32)", [id])
      )
        return bytes(true, true, 1n);
      if (
        tx.to === f.state.registry &&
        tx.data === encode("configuration(bytes32)", [id])
      )
        return bytes(...c);
      if (tx.to === f.state.adapter && tx.data === encode("configId()"))
        return bytes(id);
      if (tx.data.startsWith(encode("balanceOf(address)").slice(0, 10)))
        return bytes(100n);
      if (tx.data.startsWith(encode("allowance(address,address)").slice(0, 10)))
        return bytes(0n);
      for (const [name, value] of Object.entries(getters))
        if (tx.data === encode(name)) return value;
      if (
        tx.data.startsWith(encode("requireAdmitted(bytes32)").slice(0, 10)) ||
        tx.data === encode("checkEntry()")
      )
        return "0x";
    }
    throw Error(`Unexpected read ${method}`);
  });
  return { ...f, rpc, getters, configuration: c };
}
