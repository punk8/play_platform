import { describe, expect, it, vi } from "vitest";
import {
  DEMO_ACTIVITY,
  DEMO_PORTFOLIO,
  DEMO_VAULTS,
  DISCONNECTED_SESSION,
  EMPTY_PORTFOLIO,
  type Address,
} from "../domain";
import {
  UNCONFIGURED_DEPLOYMENT,
  assessTransactionGate,
  type DeploymentConfiguration,
} from "./config";
import { createBlockedWriteAdapter, createDemoAdapter } from "./protocol";
import { createReadOnlyEip1193Adapter, type Eip1193Provider } from "./wallet";

const account: Address = "0x1111111111111111111111111111111111111111";
const configured: DeploymentConfiguration = {
  chainId: 46630,
  chainName: "Test network",
  network: "testnet",
  rpcUrl: null,
  explorerUrl: null,
  verification: "verified",
  vaults: {
    "nvda-usdg": {
      address: "0x2222222222222222222222222222222222222222",
      bytecodeVerified: true,
      abiVersion: "test-only",
    },
  },
};

describe("transaction boundary", () => {
  it("fails closed without network, deployment, vault, wallet, and pricing evidence", () => {
    const gate = assessTransactionGate(
      UNCONFIGURED_DEPLOYMENT,
      "nvda-usdg",
      DISCONNECTED_SESSION,
    );
    expect(gate.allowed).toBe(false);
    expect(gate.reasons.map((reason) => reason.code)).toEqual([
      "network-unconfigured",
      "deployment-unverified",
      "vault-unavailable",
      "wallet-disconnected",
      "market-unavailable",
      "integration-pending",
    ]);
  });

  it("cannot enable signing by changing configuration", () => {
    const gate = assessTransactionGate(
      configured,
      "nvda-usdg",
      { account, chainId: 46630 },
      { priceStatus: "fresh", depositStatus: "open" },
    );
    expect(gate).toMatchObject({
      allowed: false,
      reasons: [{ code: "integration-pending" }],
    });
  });

  it("distinguishes network mismatch and unavailable vaults", () => {
    const gate = assessTransactionGate(configured, "unknown-vault", {
      account,
      chainId: 1,
    });
    expect(gate.reasons.map((reason) => reason.code)).toContain(
      "wrong-network",
    );
    expect(gate.reasons.map((reason) => reason.code)).toContain(
      "vault-unavailable",
    );
  });

  it("does not turn unavailable prices or paused deposits into an inferred withdrawal pause", () => {
    const gate = assessTransactionGate(
      configured,
      "nvda-usdg",
      { account, chainId: 46630 },
      {
        priceStatus: "unavailable",
        depositStatus: "paused",
        withdrawalStatus: "open",
      },
      "withdrawal",
    );
    expect(gate.reasons.map((reason) => reason.code)).toEqual([
      "integration-pending",
    ]);
  });

  it("blocks both deposit and redemption preparation", async () => {
    const adapter = createBlockedWriteAdapter(configured);
    const session = { account, chainId: 46630 };
    expect(
      (
        await adapter.prepareDeposit({
          vaultId: "nvda-usdg",
          routeId: "test-only-unconfigured-route",
          sourceChainId: 46630,
          kind: "direct-pair",
          inputs: [
            {
              asset: {
                kind: "native",
                chainId: 46630,
                decimals: 18,
                configVersion: "test-only",
              },
              amountRaw: 1n,
            },
            {
              asset: {
                kind: "erc20",
                chainId: 46630,
                address: account,
                decimals: 6,
                configVersion: "test-only",
              },
              amountRaw: 1n,
            },
          ],
          session,
        })
      ).allowed,
    ).toBe(false);
    expect(
      (
        await adapter.prepareWithdrawal({
          vaultId: "nvda-usdg",
          positionUnits: 1n,
          accountingKind: "pending",
          session,
        })
      ).allowed,
    ).toBe(false);
  });
});

describe("honest example data", () => {
  it("has no fake connected account, transaction, deployed address, or known-zero fee", () => {
    expect(DEMO_PORTFOLIO.account).toBeNull();
    expect(
      DEMO_PORTFOLIO.positions.every(
        (position) =>
          position.accountingKind === "pending" &&
          position.positionUnits === null,
      ),
    ).toBe(true);
    expect(EMPTY_PORTFOLIO.totalValueUsd).toBeNull();
    expect(DEMO_VAULTS.map((vault) => vault.symbol)).toEqual([
      "NVDA",
      "ETH",
      "SPY",
    ]);
    for (const vault of DEMO_VAULTS) {
      expect(vault.provenance).toBe("demo");
      expect(vault.status).toBe("preview");
      expect(vault.accountingKind).toBe("pending");
      expect(vault.manager).toEqual({ name: "Playpot", status: "proposed" });
      expect(vault.assets.every((asset) => asset.address === null)).toBe(true);
      expect(vault.fees.managementBps).toBeNull();
      expect(vault.market.priceStatus).toBe("unavailable");
    }
    for (const activity of DEMO_ACTIVITY) {
      expect(activity.transactionHash).toBeNull();
      expect(activity.status).toBe("example");
    }
  });

  it("keeps example portfolio totals internally consistent and lookup missing values explicit", async () => {
    expect(
      DEMO_PORTFOLIO.positions.reduce(
        (sum, position) => sum + position.valueUsd,
        0,
      ),
    ).toBeCloseTo(DEMO_PORTFOLIO.totalValueUsd!, 8);
    expect(
      DEMO_PORTFOLIO.positions.reduce(
        (sum, position) => sum + position.changeUsd,
        0,
      ),
    ).toBeCloseTo(DEMO_PORTFOLIO.changeUsd!, 8);
    expect(await createDemoAdapter().getVault("missing")).toBeNull();
  });
});

describe("read-only wallet", () => {
  it("does not prompt or request signatures while reading the session", async () => {
    const request = vi.fn(async ({ method }: { method: string }) =>
      method === "eth_accounts" ? [account] : "0xb626",
    );
    const adapter = createReadOnlyEip1193Adapter({ request });
    expect(request).not.toHaveBeenCalled();
    expect(await adapter.readSession()).toEqual({ account, chainId: 46630 });
    expect(request.mock.calls.map(([input]) => input.method)).toEqual([
      "eth_accounts",
      "eth_chainId",
    ]);
  });

  it("requests access only through the explicit connection method", async () => {
    const request = vi.fn(async ({ method }: { method: string }) =>
      method === "eth_requestAccounts" ? [account] : "0xb626",
    );
    expect(
      await createReadOnlyEip1193Adapter({ request }).requestConnection(),
    ).toEqual({ account, chainId: 46630 });
    expect(request.mock.calls.map(([input]) => input.method)).toEqual([
      "eth_requestAccounts",
      "eth_chainId",
    ]);
  });

  it("handles a declined connection without fabricating a session", async () => {
    const request = vi.fn(async () => {
      throw { code: 4001 };
    });
    await expect(
      createReadOnlyEip1193Adapter({ request }).requestConnection(),
    ).rejects.toMatchObject({ code: "rejected" });
  });

  it.each([
    { accounts: ["0x123"] },
    { accounts: ["0x0000000000000000000000000000000000000000"] },
    { accounts: "not-an-array" },
  ])("rejects malformed account response $accounts", async ({ accounts }) => {
    const provider: Eip1193Provider = {
      request: async ({ method }) =>
        method === "eth_accounts" ? accounts : "0xb626",
    };
    await expect(
      createReadOnlyEip1193Adapter(provider).readSession(),
    ).rejects.toMatchObject({ code: "invalid-response" });
  });

  it("ignores late account refreshes after disconnect and removes listeners", async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    let resolveAccounts: (accounts: unknown) => void = () => {};
    const provider: Eip1193Provider = {
      request: async ({ method }) =>
        method === "eth_accounts"
          ? new Promise((resolve) => {
              resolveAccounts = resolve;
            })
          : "0xb626",
      on: (event, listener) => {
        listeners.set(event, listener);
      },
      removeListener: (event) => {
        listeners.delete(event);
      },
    };
    const onChange = vi.fn();
    const cleanup = createReadOnlyEip1193Adapter(provider).subscribe(onChange);
    listeners.get("accountsChanged")?.();
    listeners.get("disconnect")?.();
    resolveAccounts([account]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChange.mock.calls).toEqual([[DISCONNECTED_SESSION]]);
    cleanup();
    expect(listeners.size).toBe(0);
  });
});
