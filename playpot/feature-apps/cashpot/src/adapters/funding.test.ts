import { describe, expect, it } from "vitest";
import {
  DEMO_VAULTS,
  type Address,
  type FundingAmount,
  type FundingRequest,
} from "../domain";
import { getFundingRoutes, UNAVAILABLE_FUNDING_ROUTES } from "./funding";
import { createBlockedWriteAdapter, createDemoAdapter } from "./protocol";
import type { DeploymentConfiguration } from "./config";

// Synthetic identities for rejection tests, never a catalog or deployment entry.
const account: Address = "0x1111111111111111111111111111111111111111";
const nativeInput: FundingAmount = {
  asset: {
    kind: "native",
    chainId: 46630,
    decimals: 18,
    configVersion: "test-only",
  },
  amountRaw: 1n,
};
const tokenInput: FundingAmount = {
  asset: {
    kind: "erc20",
    chainId: 46630,
    address: account,
    decimals: 6,
    configVersion: "test-only",
  },
  amountRaw: 1n,
};
const configured: DeploymentConfiguration = {
  chainId: 46630,
  chainName: "Synthetic rejection test",
  network: "testnet",
  rpcUrl: null,
  explorerUrl: null,
  verification: "verified",
  vaults: {
    "nvda-usdg": {
      address: account,
      bytecodeVerified: true,
      abiVersion: "test-only",
    },
  },
};

describe("preview funding admission", () => {
  it.each([
    ...DEMO_VAULTS.map((vault) => vault.id),
    "unknown",
    "__proto__",
    "",
  ])("does not derive accepted input assets or routes from %j", (vaultId) => {
    const catalog = getFundingRoutes(vaultId);
    expect(catalog).toEqual({
      vaultId,
      status: "unavailable",
      routes: [],
      reason: "No verified funding routes are configured.",
    });
    expect(catalog.routes).toBe(UNAVAILABLE_FUNDING_ROUTES);
  });

  it("prevents caller mutation from injecting a route into later reads", () => {
    const catalog = getFundingRoutes("nvda-usdg");
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.routes)).toBe(true);
    expect(Reflect.set(catalog.routes, "0", { routeId: "injected" })).toBe(
      false,
    );
    expect(getFundingRoutes("nvda-usdg").routes).toHaveLength(0);
  });

  it("does not make demonstration vaults fundable through the demo reader", async () => {
    const adapter = createDemoAdapter();
    expect((await adapter.listVaults()).length).toBeGreaterThan(0);
    const catalog = await adapter.getFundingRoutes("nvda-usdg");
    expect(catalog.status).toBe("unavailable");
    expect(catalog.routes).toHaveLength(0);
  });

  const requests: readonly FundingRequest[] = [
    {
      vaultId: "nvda-usdg",
      routeId: "unadmitted-direct",
      sourceChainId: 46630,
      kind: "direct-pair",
      inputs: [nativeInput, tokenInput],
      session: { account, chainId: 46630 },
    },
    {
      vaultId: "nvda-usdg",
      routeId: "unadmitted-routed",
      sourceChainId: 46630,
      kind: "routed-single-input",
      inputs: [tokenInput],
      session: { account, chainId: 46630 },
    },
    {
      vaultId: "nvda-usdg",
      routeId: "unadmitted-other-chain",
      sourceChainId: 1,
      kind: "routed-single-input",
      inputs: [{ ...tokenInput, asset: { ...tokenInput.asset, chainId: 1 } }],
      session: { account, chainId: 1 },
    },
  ];
  it.each(requests)(
    "blocks $routeId despite a configured vault and connected wallet",
    async (request) => {
      const gate =
        await createBlockedWriteAdapter(configured).prepareDeposit(request);
      expect(gate.allowed).toBe(false);
      expect(gate.reasons.map((reason) => reason.code)).toContain(
        "funding-route-unavailable",
      );
      expect(gate.reasons.map((reason) => reason.code)).toContain(
        "integration-pending",
      );
    },
  );
});
