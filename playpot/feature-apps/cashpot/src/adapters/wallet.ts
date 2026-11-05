import {
  DISCONNECTED_SESSION,
  type Address,
  type WalletSession,
} from "../domain";
import { isAddress } from "./config";

export interface Eip1193Provider {
  request(args: {
    readonly method: string;
    readonly params?: readonly unknown[] | object;
  }): Promise<unknown>;
  on?(
    event: "accountsChanged" | "chainChanged" | "disconnect",
    listener: (...args: unknown[]) => void,
  ): void;
  removeListener?(
    event: "accountsChanged" | "chainChanged" | "disconnect",
    listener: (...args: unknown[]) => void,
  ): void;
}

export class WalletConnectionError extends Error {
  constructor(
    public readonly code:
      | "rejected"
      | "pending"
      | "invalid-response"
      | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "WalletConnectionError";
  }
}

function connectionError(error: unknown): WalletConnectionError {
  if (error instanceof WalletConnectionError) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  if (code === 4001)
    return new WalletConnectionError(
      "rejected",
      "Connection request was declined. You can try again when you’re ready.",
    );
  if (code === -32002)
    return new WalletConnectionError(
      "pending",
      "A connection request is already open in your wallet.",
    );
  return new WalletConnectionError(
    "unavailable",
    "The wallet could not be reached. Open it and try again.",
  );
}

function parseAccounts(value: unknown): readonly Address[] {
  if (!Array.isArray(value) || !value.every(isAddress))
    throw new WalletConnectionError(
      "invalid-response",
      "The wallet returned an invalid account response.",
    );
  return value;
}

function parseChainId(value: unknown): number {
  if (
    typeof value !== "string" ||
    !/^0x[0-9a-f]+$/i.test(value) ||
    value.length > 16
  )
    throw new WalletConnectionError(
      "invalid-response",
      "The wallet returned an invalid network response.",
    );
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new WalletConnectionError(
      "invalid-response",
      "The wallet returned an unsupported network identifier.",
    );
  return parsed;
}

export interface ReadOnlyWalletAdapter {
  /** Uses eth_accounts only; never opens an authorization prompt. */
  readSession(): Promise<WalletSession>;
  /** Call only from an explicit user connection action. */
  requestConnection(): Promise<WalletSession>;
  /** Returns cleanup; events re-read account and chain for one UI update. */
  subscribe(
    onChange: (session: WalletSession) => void,
    onError?: (error: WalletConnectionError) => void,
  ): () => void;
}

/** Only account/network requests exist here. No signatures, token approvals, or transaction RPCs. */
export function createReadOnlyEip1193Adapter(
  provider: Eip1193Provider,
): ReadOnlyWalletAdapter {
  const readSession = async (): Promise<WalletSession> => {
    try {
      const [accounts, chainId] = await Promise.all([
        provider.request({ method: "eth_accounts" }),
        provider.request({ method: "eth_chainId" }),
      ]);
      return {
        account: parseAccounts(accounts)[0] ?? null,
        chainId: parseChainId(chainId),
      };
    } catch (error) {
      throw connectionError(error);
    }
  };
  return {
    readSession,
    async requestConnection() {
      try {
        const accounts = parseAccounts(
          await provider.request({ method: "eth_requestAccounts" }),
        );
        const chainId = parseChainId(
          await provider.request({ method: "eth_chainId" }),
        );
        return { account: accounts[0] ?? null, chainId };
      } catch (error) {
        throw connectionError(error);
      }
    },
    subscribe(onChange, onError) {
      // Register only if subscriptions can be removed; avoid leaked callbacks.
      if (!provider.on || !provider.removeListener) return () => {};
      let disposed = false;
      let revision = 0;
      const refresh = () => {
        const requestRevision = ++revision;
        void readSession()
          .then((session) => {
            if (!disposed && requestRevision === revision) onChange(session);
          })
          .catch((error: unknown) => {
            if (!disposed && requestRevision === revision) {
              onChange(DISCONNECTED_SESSION);
              onError?.(connectionError(error));
            }
          });
      };
      const disconnect = () => {
        revision++;
        if (!disposed) onChange(DISCONNECTED_SESSION);
      };
      provider.on("accountsChanged", refresh);
      provider.on("chainChanged", refresh);
      provider.on("disconnect", disconnect);
      return () => {
        disposed = true;
        revision++;
        provider.removeListener?.("accountsChanged", refresh);
        provider.removeListener?.("chainChanged", refresh);
        provider.removeListener?.("disconnect", disconnect);
      };
    },
  };
}
