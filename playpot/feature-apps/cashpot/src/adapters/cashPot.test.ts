import { describe, expect, it, vi } from "vitest";
import {
  createCashPotExecutor,
  createCashPotReader,
  encode,
  isLoopbackUrl,
  rawAmount,
  word,
} from "./cashPot";
import {
  address,
  bytes,
  fixture,
  HASH,
  readFixture,
  TX,
} from "../test/cashPotMocks";

describe("current Cash Pot direct RPC reads", () => {
  it("decodes a canonical current ABI, hashes config and binds adapter/owner", async () => {
    const f = readFixture();
    const s = await createCashPotReader(f.reader.config, f.rpc).read(
      f.state.owner,
    );
    expect(s).toMatchObject({
      owner: f.state.owner,
      chainId: 31337,
      entryAvailable: true,
      verifiedRuntime: true,
      lower: -60n,
      upper: 60n,
      balances: [10n, 20n],
    });
    expect(
      f.rpc.mock.calls
        .filter(([m]) => m === "eth_call")
        .every(([, p]) => p[1] === "0x10"),
    ).toBe(true);
  });
  it("rejects malformed current ABI and a different config chain", async () => {
    const f = readFixture();
    f.getters["chainId()"] = bytes(1n);
    await expect(
      createCashPotReader(f.reader.config, f.rpc).read(),
    ).rejects.toThrow("chain mismatch");
    f.getters["chainId()"] = "0x";
    await expect(
      createCashPotReader(f.reader.config, f.rpc).read(),
    ).rejects.toThrow("ABI");
  });
  it("keeps exit reads available when runtime policy rejects entries", async () => {
    const f = readFixture();
    const original = f.rpc.getMockImplementation()!;
    f.rpc.mockImplementation(async (m, p) => {
      if (
        m === "eth_call" &&
        (p[0] as { data: string }).data.startsWith(
          encode("requireAdmitted(bytes32)").slice(0, 10),
        )
      )
        throw Error("Policy rejected");
      return original(m, p);
    });
    const s = await createCashPotReader(f.reader.config, f.rpc).read();
    expect(s.entryAvailable).toBe(false);
    expect(s.owner).toBe(f.state.owner);
  });
});
describe("local exact wallet intent", () => {
  it.each([
    "http://127.0.0.1.evil:8545",
    "https://example.com",
    "http://user@localhost:8545",
    "file:///tmp/rpc",
  ])("blocks non-loopback URL %s", (value) =>
    expect(isLoopbackUrl(value)).toBe(false),
  );
  it("encodes the known ERC20 selector and bounded raw amounts", () => {
    expect(encode("approve(address,uint256)", [address(10), 5n])).toBe(
      `0x095ea7b3${word(address(10))}${word(5n)}`,
    );
    expect(() => rawAmount("1.2")).toThrow();
    expect(() => rawAmount((1n << 128n).toString())).toThrow();
  });
  it("reviews and verifies the exact mined pause transaction", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const review = await x.review({ kind: "pause", paused: true });
    expect(review.transaction).toEqual({
      from: f.state.owner,
      to: f.state.position,
      value: "0x0",
      chainId: "0x7a69",
      gas: "0x1d4c0",
      gasPrice: "0x3b9aca00",
      data: encode("setEntryPaused(bool)", [true]),
    });
    expect(await x.submit(review)).toBe(TX);
    expect(
      f.request.mock.calls.filter(([a]) => a.method === "eth_sendTransaction"),
    ).toHaveLength(1);
    await expect(x.submit(review)).rejects.toThrow("consumed");
    x.dispose();
  });
  it("handles exact approvals, zero reset, then funding without invented liquidity", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const action = { kind: "fundIdle" as const, amount0: "5", amount1: "0" };
    let r = await x.review(action);
    expect(r.transaction.to).toBe(f.state.tokens[0]);
    expect(r.transaction.data).toBe(
      encode("approve(address,uint256)", [f.state.position, 5n]),
    );
    f.state.allowances = [99n, 0n];
    r = await x.review(action);
    expect(r.transaction.data).toBe(
      encode("approve(address,uint256)", [f.state.position, 0n]),
    );
    f.state.allowances = [5n, 0n];
    r = await x.review(action);
    expect(r.transaction.to).toBe(f.state.position);
    expect(r.transaction.data).toBe(
      encode("fundIdle(uint128,uint128,uint256,bytes32)", [
        5n,
        0n,
        BigInt(r.deadline),
        HASH,
      ]),
    );
    x.dispose();
  });
  it.each(["chain", "owner", "runtime", "url"])(
    "blocks %s before wallet submission",
    async (kind) => {
      const f = fixture();
      if (kind === "chain") f.setChain("0x1");
      if (kind === "owner") f.setAccount(address(99));
      if (kind === "runtime") f.state.verifiedRuntime = false;
      if (kind === "url") f.reader.config.rpcUrl = "https://example.com";
      const x = createCashPotExecutor(f.reader, f.provider);
      await expect(x.review({ kind: "collectFees" })).rejects.toThrow();
      expect(
        f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
      ).toBe(false);
      x.dispose();
    },
  );
  it.each(["state", "account", "chain", "event", "expiry"])(
    "invalidates %s changed after review",
    async (kind) => {
      const f = fixture();
      const x = createCashPotExecutor(f.reader, f.provider);
      const r = await x.review({ kind: "collectFees" });
      if (kind === "state") f.state.fingerprint = "changed";
      if (kind === "account") f.setAccount(address(99));
      if (kind === "chain") f.setChain("0x1");
      if (kind === "event") f.emit("accountsChanged");
      if (kind === "expiry")
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31000);
      await expect(x.submit(r)).rejects.toThrow();
      expect(
        f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
      ).toBe(false);
      x.dispose();
    },
  );
  it("keeps exits independent of admission/keeper and binds all explicit minima", async () => {
    const f = fixture();
    f.state.entryAvailable = false;
    f.state.entryPaused = true;
    f.state.admission = false;
    const x = createCashPotExecutor(f.reader, f.provider);
    const r = await x.review({
      kind: "exitAll",
      minPrincipal0: "1",
      minPrincipal1: "2",
      minTotal0: "3",
      minTotal1: "4",
    });
    expect(r.transaction.data).toBe(
      encode("exitAll(uint128,uint128,uint256,uint256,uint256,bytes32)", [
        1n,
        2n,
        3n,
        4n,
        BigInt(r.deadline),
        HASH,
      ]),
    );
    expect(r.label).toContain(f.state.owner);
    await expect(
      x.review({ kind: "fundIdle", amount0: "5", amount1: "0" }),
    ).rejects.toThrow("entries");
    x.dispose();
  });
  it.each(["reject", "revert", "receipt", "calldata", "walletRpc"])(
    "fails safely on %s and consumes review",
    async (kind) => {
      const f = fixture();
      const x = createCashPotExecutor(f.reader, f.provider);
      const r = await x.review({ kind: "revokeKeeper" });
      const original = f.rpc.getMockImplementation()!;
      if (kind === "reject") {
        const originalWallet = f.request.getMockImplementation()!;
        f.request.mockImplementation(async (a) => {
          if (a.method === "eth_sendTransaction") throw { code: 4001 };
          return originalWallet(a);
        });
      } else if (kind === "walletRpc") {
        const originalWallet = f.request.getMockImplementation()!;
        f.request.mockImplementation(async (a) =>
          a.method === "eth_getBlockByNumber"
            ? { hash: "wrong" }
            : originalWallet(a),
        );
      } else
        f.rpc.mockImplementation(async (m, p) => {
          const result = await original(m, p);
          if (m === "eth_getTransactionReceipt") {
            if (kind === "revert")
              return { ...(result as object), status: "0x0" };
            if (kind === "receipt")
              return { ...(result as object), to: address(99) };
          }
          if (m === "eth_getTransactionByHash" && kind === "calldata")
            return { ...(result as object), input: "0xdeadbeef" };
          return result;
        });
      await expect(x.submit(r)).rejects.toBeDefined();
      await expect(x.submit(r)).rejects.toThrow("consumed");
      x.dispose();
    },
  );
  it.each(["genesis", "runtime", "simulation"])(
    "rejects a divergent wallet %s even on chain 31337",
    async (kind) => {
      const f = fixture();
      const original = f.request.getMockImplementation()!;
      f.request.mockImplementation(async (args) => {
        if (
          kind === "genesis" &&
          args.method === "eth_getBlockByNumber" &&
          (args.params as unknown[])[0] === "0x0"
        )
          return { hash: `0x${"c".repeat(64)}` };
        if (kind === "runtime" && args.method === "eth_getCode")
          return "0x6001";
        if (kind === "simulation" && args.method === "eth_call")
          return "0xdeadbeef";
        return original(args);
      });
      const x = createCashPotExecutor(f.reader, f.provider);
      await expect(x.review({ kind: "collectFees" })).rejects.toThrow();
      expect(
        f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
      ).toBe(false);
      x.dispose();
    },
  );
  it("rejects a false token approval simulation", async () => {
    const f = fixture();
    const original = f.rpc.getMockImplementation()!;
    f.rpc.mockImplementation(async (m, p) =>
      m === "eth_call" ? bytes(false) : original(m, p),
    );
    const x = createCashPotExecutor(f.reader, f.provider);
    await expect(
      x.review({ kind: "fundIdle", amount0: "5", amount1: "0" }),
    ).rejects.toThrow("Simulation returned false");
    x.dispose();
  });
  it("invalidates the action if the account changes during the final wallet simulation", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const r = await x.review({ kind: "collectFees" });
    const original = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (a) => {
      if (a.method === "eth_call") {
        f.setAccount(address(99));
        f.emit("accountsChanged");
      }
      return original(a);
    });
    await expect(x.submit(r)).rejects.toThrow("Wallet changed");
    expect(
      f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
    ).toBe(false);
    x.dispose();
  });
  it("blocks an estimate above the exact reviewed gas budget", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const r = await x.review({ kind: "collectFees" });
    const original = f.rpc.getMockImplementation()!;
    f.rpc.mockImplementation(async (m, p) =>
      m === "eth_estimateGas" ? "0x100000" : original(m, p),
    );
    await expect(x.submit(r)).rejects.toThrow("Gas changed");
    expect(
      f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
    ).toBe(false);
    x.dispose();
  });
  it("blocks further reviews when a submitted receipt cannot be authenticated", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const r = await x.review({ kind: "collectFees" });
    const original = f.rpc.getMockImplementation()!;
    f.rpc.mockImplementation(async (m, p) => {
      const result = await original(m, p);
      return m === "eth_getTransactionReceipt"
        ? { ...(result as object), to: address(99) }
        : result;
    });
    await expect(x.submit(r)).rejects.toThrow("receipt identity");
    await expect(x.review({ kind: "collectFees" })).rejects.toThrow(
      "independent receipt verification",
    );
    x.dispose();
  });
  it("new reviews invalidate previously issued exact intents", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const old = await x.review({ kind: "collectFees" });
    await x.review({ kind: "pause", paused: true });
    await expect(x.submit(old)).rejects.toThrow("expired or wallet changed");
    x.dispose();
  });
});

describe("pending local transaction recovery", () => {
  it("retains pending state when matching receipt/transaction responses omit canonical hashes", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const review = await x.review({ kind: "revokeKeeper" });
    const original = f.rpc.getMockImplementation()!;
    let phase = "interrupted";
    f.rpc.mockImplementation(async (m, p) => {
      if (m === "eth_getTransactionReceipt" && phase === "interrupted")
        throw Error("RPC interrupted after submit");
      if (phase === "malformed" && m === "eth_getBlockByNumber") return {};
      const result = await original(m, p);
      if (
        phase === "malformed" &&
        ["eth_getTransactionReceipt", "eth_getTransactionByHash"].includes(m)
      ) {
        const withoutHash = { ...(result as Record<string, unknown>) };
        delete withoutHash.blockHash;
        return withoutHash;
      }
      return result;
    });
    await expect(x.submit(review)).rejects.toThrow("RPC interrupted");
    phase = "malformed";
    await expect(x.recoverPending()).rejects.toThrow("receipt identity");
    expect(x.pendingHash()).toBe(TX);
    phase = "mined";
    expect(await x.recoverPending()).toBe(TX);
    expect(x.pendingHash()).toBe(null);
    x.dispose();
  });
  it("keeps a null receipt blocked then verifies the exact later mined receipt", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const review = await x.review({ kind: "revokeKeeper" });
    const original = f.rpc.getMockImplementation()!;
    let phase = "error";
    f.rpc.mockImplementation(async (m, p) => {
      if (m === "eth_getTransactionReceipt") {
        if (phase === "error") throw Error("RPC interrupted after submit");
        if (phase === "pending") return null;
      }
      return original(m, p);
    });
    await expect(x.submit(review)).rejects.toThrow("RPC interrupted");
    expect(x.pendingHash()).toBe(TX);
    await expect(x.review({ kind: "collectFees" })).rejects.toThrow(
      "independent receipt verification",
    );
    phase = "pending";
    expect(await x.recoverPending()).toBe(null);
    expect(x.pendingHash()).toBe(TX);
    phase = "mined";
    expect(await x.recoverPending()).toBe(TX);
    expect(x.pendingHash()).toBe(null);
    expect((await x.review({ kind: "collectFees" })).label).toContain(
      "Collect venue fees",
    );
    x.dispose();
  });
  it("does not clear a mismatched receipt, but clears an authenticated revert", async () => {
    const f = fixture();
    const x = createCashPotExecutor(f.reader, f.provider);
    const review = await x.review({ kind: "revokeKeeper" });
    const original = f.rpc.getMockImplementation()!;
    let corrupt = true;
    f.rpc.mockImplementation(async (m, p) => {
      const result = await original(m, p);
      if (m === "eth_getTransactionReceipt")
        return {
          ...(result as object),
          status: "0x0",
          ...(corrupt ? { to: address(99) } : {}),
        };
      return result;
    });
    await expect(x.submit(review)).rejects.toThrow("receipt identity");
    await expect(x.recoverPending()).rejects.toThrow("receipt identity");
    expect(x.pendingHash()).toBe(TX);
    corrupt = false;
    await expect(x.recoverPending()).rejects.toThrow("Receipt verified");
    expect(x.pendingHash()).toBe(null);
    expect((await x.review({ kind: "collectFees" })).label).toContain(
      "Collect venue fees",
    );
    x.dispose();
  });
});
