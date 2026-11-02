import {
  DEMO_ACTIVITY,
  DEMO_PORTFOLIO,
  DEMO_VAULTS,
  type Activity,
  type Address,
  type FundingRequest,
  type FundingRouteCatalog,
  type Portfolio,
  type PositionAccountingKind,
  type Vault,
  type WalletSession,
} from "../domain";
import {
  assessTransactionGate,
  type DeploymentConfiguration,
  type TransactionGate,
} from "./config";
import { getFundingRoutes } from "./funding";

export interface VaultReadAdapter {
  readonly mode: "demo" | "live";
  listVaults(): Promise<readonly Vault[]>;
  getVault(id: string): Promise<Vault | null>;
  getPortfolio(account: Address | null): Promise<Portfolio>;
  getActivity(account: Address | null): Promise<readonly Activity[]>;
  getFundingRoutes(vaultId: string): Promise<FundingRouteCatalog>;
}

/** Use only after explicit selection of the example experience. */
export function createDemoAdapter(): VaultReadAdapter {
  return {
    mode: "demo",
    async listVaults() {
      return DEMO_VAULTS;
    },
    async getVault(id) {
      return DEMO_VAULTS.find((vault) => vault.id === id) ?? null;
    },
    async getPortfolio() {
      return DEMO_PORTFOLIO;
    },
    async getActivity() {
      return DEMO_ACTIVITY;
    },
    async getFundingRoutes(vaultId) {
      return getFundingRoutes(vaultId);
    },
  };
}

/** These requests are boundaries, not calldata or executable quotes. */
export type DepositRequest = FundingRequest;
export interface WithdrawalRequest {
  readonly vaultId: string;
  readonly positionUnits: bigint;
  readonly accountingKind: PositionAccountingKind;
  readonly session: WalletSession;
}
export interface VaultWriteAdapter {
  prepareDeposit(request: DepositRequest): Promise<TransactionGate>;
  prepareWithdrawal(request: WithdrawalRequest): Promise<TransactionGate>;
}

/** Deliberately contains no provider or signer. No config can turn this into a write. */
export function createBlockedWriteAdapter(
  config: DeploymentConfiguration,
): VaultWriteAdapter {
  return {
    async prepareDeposit(request) {
      const gate = assessTransactionGate(
        config,
        request.vaultId,
        request.session,
      );
      return {
        ...gate,
        reasons: [
          ...gate.reasons,
          {
            code: "funding-route-unavailable",
            message: getFundingRoutes(request.vaultId).reason,
          },
        ],
      };
    },
    async prepareWithdrawal(request) {
      return assessTransactionGate(
        config,
        request.vaultId,
        request.session,
        undefined,
        "withdrawal",
      );
    },
  };
}
