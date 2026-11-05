import type { Address, Vault, WalletSession } from "../domain";

export interface DeploymentConfiguration {
  readonly chainId: number | null;
  readonly chainName: string;
  readonly network: "unconfigured" | "testnet" | "mainnet";
  readonly rpcUrl: string | null;
  readonly explorerUrl: string | null;
  readonly verification: "unverified" | "verified";
  readonly vaults: Readonly<
    Record<
      string,
      {
        readonly address: Address | null;
        readonly bytecodeVerified: boolean;
        readonly abiVersion: string | null;
      }
    >
  >;
}

/** A public configuration is not proof of a deployment. No guessed addresses. */
export const UNCONFIGURED_DEPLOYMENT: DeploymentConfiguration = {
  chainId: null,
  chainName: "Robinhood Chain · connection pending",
  network: "unconfigured",
  rpcUrl: null,
  explorerUrl: null,
  verification: "unverified",
  vaults: {},
};

export function isAddress(value: unknown): value is Address {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(value) &&
    !/^0x0{40}$/i.test(value)
  );
}

export type TransactionBlockCode =
  | "network-unconfigured"
  | "deployment-unverified"
  | "vault-unavailable"
  | "wallet-disconnected"
  | "wrong-network"
  | "market-unavailable"
  | "funding-route-unavailable"
  | "integration-pending";
export interface TransactionBlock {
  readonly code: TransactionBlockCode;
  readonly message: string;
}
export interface TransactionGate {
  /** This baseline has no signing implementation. Config alone cannot enable it. */
  readonly allowed: false;
  readonly reasons: readonly TransactionBlock[];
}

export function assessTransactionGate(
  config: DeploymentConfiguration,
  vaultId: string,
  session: WalletSession,
  market: Pick<Vault["market"], "priceStatus" | "depositStatus"> &
    Partial<Pick<Vault["market"], "withdrawalStatus">> = {
    priceStatus: "unavailable",
    depositStatus: "unavailable",
  },
  action: "deposit" | "withdrawal" = "deposit",
): TransactionGate {
  const reasons: TransactionBlock[] = [];
  if (
    config.chainId === null ||
    !Number.isSafeInteger(config.chainId) ||
    config.chainId <= 0 ||
    config.network === "unconfigured"
  ) {
    reasons.push({
      code: "network-unconfigured",
      message: "The target network has not been configured and verified.",
    });
  }
  if (config.verification !== "verified")
    reasons.push({
      code: "deployment-unverified",
      message: "Contract deployment and configuration are not verified.",
    });
  const vault = config.vaults[vaultId];
  if (
    !vault ||
    !isAddress(vault.address) ||
    !vault.bytecodeVerified ||
    !vault.abiVersion?.trim()
  ) {
    reasons.push({
      code: "vault-unavailable",
      message: "No verified contract is available for this vault.",
    });
  }
  if (!isAddress(session.account))
    reasons.push({
      code: "wallet-disconnected",
      message: "Connect an account to review its network and balances.",
    });
  else if (config.chainId !== null && session.chainId !== config.chainId)
    reasons.push({
      code: "wrong-network",
      message: "Your connected account is on a different network.",
    });
  if (
    action === "deposit" &&
    (market.priceStatus !== "fresh" || market.depositStatus !== "open")
  )
    reasons.push({
      code: "market-unavailable",
      message:
        "A verified deposit policy and fresh execution price are required for this action.",
    });
  if (action === "withdrawal" && market.withdrawalStatus !== "open")
    reasons.push({
      code: "market-unavailable",
      message:
        "A verified withdrawal path and its current availability are required for this action.",
    });
  reasons.push({
    code: "integration-pending",
    message:
      "Deposits and withdrawals are unavailable until audited contract integration and execution checks are complete.",
  });
  return { allowed: false, reasons };
}
