import { keccak_256 } from "@noble/hashes/sha3.js";
import { isAddress } from "./config";
import { createReadOnlyEip1193Adapter, type Eip1193Provider } from "./wallet";

export type Hex = `0x${string}`;
export interface CashPotConfig {
  rpcUrl: string;
  position: string;
  runtimeHash?: string;
}
export type Rpc = (
  method: string,
  params: readonly unknown[],
) => Promise<unknown>;
export const ZERO = `0x${"0".repeat(64)}`;
const MAX128 = (1n << 128n) - 1n;
const MAX256 = (1n << 256n) - 1n;
const fail = (message: string): never => {
  throw new Error(message);
};
function assert(value: unknown, message: string): asserts value {
  if (!value) fail(message);
}
export function keccak(hex: string): Hex {
  assert(/^0x(?:[a-f0-9]{2})*$/i.test(hex), "Invalid hex bytes.");
  return `0x${Array.from(keccak_256(Uint8Array.from(hex.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16))), (x) => x.toString(16).padStart(2, "0")).join("")}`;
}
export function word(value: bigint | string | boolean): string {
  if (typeof value === "boolean") return word(value ? 1n : 0n);
  if (typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value))
    return value.slice(2).toLowerCase();
  const n = BigInt(value);
  assert(n >= 0n && n <= MAX256, "Value is outside uint256.");
  return n.toString(16).padStart(64, "0");
}
export function encode(
  signature: string,
  args: readonly (bigint | string | boolean)[] = [],
): Hex {
  const bytes = new TextEncoder().encode(signature);
  const selector = Array.from(keccak_256(bytes), (x) =>
    x.toString(16).padStart(2, "0"),
  )
    .join("")
    .slice(0, 8);
  return `0x${selector}${args.map(word).join("")}`;
}
function words(value: unknown, count: number): string[] {
  assert(
    typeof value === "string" &&
      new RegExp(`^0x[0-9a-fA-F]{${count * 64}}$`).test(value),
    "Contract response does not match current CashPot ABI.",
  );
  return value.slice(2).toLowerCase().match(/.{64}/g)!;
}
function addr(value: string, zero = false): string {
  assert(/^0{24}[a-f0-9]{40}$/.test(value), "Invalid ABI address.");
  const result = `0x${value.slice(24)}`;
  assert(zero || isAddress(result), "Zero contract address.");
  return result;
}
function flag(value: string): boolean {
  assert(value === word(0n) || value === word(1n), "Invalid ABI boolean.");
  return value === word(1n);
}
export function rawAmount(value: string, bits = 128): bigint {
  assert(
    /^(0|[1-9][0-9]{0,77})$/.test(value),
    "Use a whole, nonnegative raw token amount.",
  );
  const n = BigInt(value);
  assert(n <= (bits === 128 ? MAX128 : MAX256), `Amount exceeds uint${bits}.`);
  return n;
}
export function isLoopbackUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}
export function configuredCashPot(): CashPotConfig | null {
  const env = (import.meta as ImportMeta & { env?: Record<string, string> })
    .env;
  return env?.VITE_CASH_POT_RPC_URL && env.VITE_CASH_POT_POSITION
    ? {
        rpcUrl: env.VITE_CASH_POT_RPC_URL,
        position: env.VITE_CASH_POT_POSITION,
        runtimeHash: env.VITE_CASH_POT_RUNTIME_HASH,
      }
    : null;
}
export function createRpc(url: string): Rpc {
  const parsed = new URL(url);
  assert(
    ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password,
    "Invalid public RPC URL.",
  );
  let id = 0;
  return async (method, params) => {
    const requestId = ++id;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(12_000),
    });
    assert(response.ok, "RPC read failed.");
    const payload = await response.json();
    assert(
      payload.jsonrpc === "2.0" &&
        payload.id === requestId &&
        !payload.error &&
        Object.hasOwn(payload, "result"),
      "RPC request failed or reverted.",
    );
    return payload.result;
  };
}
export interface CashPotSnapshot {
  position: string;
  chainId: number;
  block: string;
  blockHash: string;
  timestamp: number;
  observedAt: number;
  runtimeHash: string;
  verifiedRuntime: boolean;
  owner: string;
  registry: string;
  adapter: string;
  configId: string;
  activeConfigId: string;
  configHash: string;
  entryConfigHash: string;
  stateHash: string;
  tokens: readonly [string, string];
  balances: readonly [bigint, bigint];
  walletBalances: readonly [bigint, bigint];
  allowances: readonly [bigint, bigint];
  entryPaused: boolean;
  keeper: string;
  keeperExpiresAt: bigint;
  pendingPlanHash: string;
  pendingPlanKind: bigint;
  liquidity: bigint;
  lower: bigint;
  upper: bigint;
  admission: boolean;
  revision: bigint;
  entryAvailable: boolean;
  performanceFeeBps: bigint;
  keeperBounty: bigint;
  fingerprint: string;
}
export interface CashPotReader {
  read(account?: string | null): Promise<CashPotSnapshot>;
  rpc: Rpc;
  config: CashPotConfig;
}
export function createCashPotReader(
  config: CashPotConfig,
  rpc = createRpc(config.rpcUrl),
): CashPotReader {
  assert(
    isAddress(config.position),
    "Configure a valid CashPotPosition address.",
  );
  const position = config.position.toLowerCase();
  return {
    config,
    rpc,
    async read(account) {
      const chainValue = await rpc("eth_chainId", []);
      assert(
        typeof chainValue === "string" && /^0x[0-9a-f]+$/i.test(chainValue),
        "Invalid RPC chain.",
      );
      const chainId = Number(BigInt(chainValue));
      assert(Number.isSafeInteger(chainId), "Unsupported chain identifier.");
      const b = (await rpc("eth_getBlockByNumber", [
        "latest",
        false,
      ])) as Record<string, unknown>;
      assert(
        b &&
          typeof b.number === "string" &&
          /^0x[0-9a-f]+$/i.test(b.number) &&
          typeof b.hash === "string" &&
          /^0x[0-9a-f]{64}$/i.test(b.hash) &&
          typeof b.timestamp === "string" &&
          /^0x[0-9a-f]+$/i.test(b.timestamp),
        "Invalid RPC block.",
      );
      const block = b.number,
        blockHash = b.hash.toLowerCase(),
        timestamp = Number(BigInt(b.timestamp));
      const call = async (
        to: string,
        signature: string,
        args: readonly (bigint | string | boolean)[] = [],
        count = 1,
      ) =>
        words(
          await rpc("eth_call", [{ to, data: encode(signature, args) }, block]),
          count,
        );
      const one = async (signature: string) =>
        (await call(position, signature))[0];
      const names = [
        "owner()",
        "chainId()",
        "registry()",
        "adapter()",
        "configId()",
        "activeConfigId()",
        "configHash()",
        "entryConfigHash()",
        "stateHash()",
        "token0()",
        "token1()",
        "entryPaused()",
        "keeper()",
        "keeperExpiresAt()",
        "pendingPlanHash()",
        "pendingPlanKind()",
        "performanceFeeBps()",
        "keeperBounty()",
        "entryGuard()",
      ];
      const [values, code, cash] = await Promise.all([
        Promise.all(names.map(one)),
        rpc("eth_getCode", [position, block]),
        call(position, "balances()", [], 2),
      ]);
      assert(
        typeof code === "string" && /^0x(?:[a-f0-9]{2})+$/i.test(code),
        "No position runtime code.",
      );
      const runtimeHash = keccak(code);
      const [owner, contractChain, registry, adapter] = [
        addr(values[0]),
        BigInt(`0x${values[1]}`),
        addr(values[2]),
        addr(values[3]),
      ];
      assert(
        contractChain === BigInt(chainId),
        "Position and RPC chain mismatch.",
      );
      const configId = `0x${values[4]}`,
        activeConfigId = `0x${values[5]}`,
        configHash = `0x${values[6]}`,
        entryConfigHash = `0x${values[7]}`,
        stateHash = `0x${values[8]}`;
      assert(
        [
          configId,
          activeConfigId,
          configHash,
          entryConfigHash,
          stateHash,
        ].every((x) => x !== ZERO),
        "Empty configuration/state commitment.",
      );
      const tokens = [addr(values[9]), addr(values[10])] as const;
      const [
        admission,
        configuration,
        liquidity,
        adapterOwner,
        adapterRegistry,
        adapterConfig,
        wallet,
      ] = await Promise.all([
        call(registry, "admission(bytes32)", [activeConfigId], 3),
        call(registry, "configuration(bytes32)", [activeConfigId], 21),
        call(adapter, "positionLiquidity()"),
        call(adapter, "vault()"),
        call(adapter, "registry()"),
        call(adapter, "configId()"),
        account && isAddress(account)
          ? Promise.all(
              tokens.flatMap((t) => [
                call(t, "balanceOf(address)", [account]),
                call(t, "allowance(address,address)", [account, position]),
              ]),
            )
          : Promise.resolve(null),
      ]);
      assert(flag(admission[0]), "Configuration does not exist.");
      assert(
        BigInt(`0x${configuration[0]}`) === BigInt(chainId) &&
          addr(configuration[2]) === tokens[0] &&
          addr(configuration[3]) === tokens[1] &&
          addr(configuration[9]) === addr(values[18]),
        "Position configuration identity mismatch.",
      );
      assert(
        keccak(`0x${word(1n)}${configuration.join("")}`) === activeConfigId,
        "Registry configuration hash mismatch.",
      );
      assert(
        addr(adapterOwner[0]) === position &&
          addr(adapterRegistry[0]) === registry &&
          `0x${adapterConfig[0]}` === activeConfigId,
        "Adapter identity mismatch.",
      );
      assert(
        keccak(
          `0x${[2n, BigInt(chainId), configHash, activeConfigId, adapter].map(word).join("")}`,
        ) === entryConfigHash,
        "Entry configuration commitment mismatch.",
      );
      const entryPaused = flag(values[11]),
        admitted = flag(admission[1]);
      let entryAvailable = admitted && !entryPaused;
      if (entryAvailable) {
        try {
          assert(
            (await rpc("eth_call", [
              {
                to: registry,
                data: encode("requireAdmitted(bytes32)", [activeConfigId]),
              },
              block,
            ])) === "0x",
            "Admission check failed.",
          );
          assert(
            (await rpc("eth_call", [
              { to: addr(values[18]), data: encode("checkEntry()") },
              block,
            ])) === "0x",
            "Entry guard failed.",
          );
        } catch {
          entryAvailable = false;
        }
      }
      const canonical = (await rpc("eth_getBlockByNumber", [
        block,
        false,
      ])) as Record<string, unknown>;
      assert(
        canonical?.hash === b.hash,
        "Read block changed; refresh position.",
      );
      const signed = (w: string) => {
        const n = BigInt(`0x${w}`);
        return n >= 1n << 255n ? n - (1n << 256n) : n;
      };
      const snapshot: CashPotSnapshot = {
        position,
        chainId,
        block,
        blockHash,
        timestamp,
        observedAt: Date.now(),
        runtimeHash,
        verifiedRuntime: config.runtimeHash?.toLowerCase() === runtimeHash,
        owner,
        registry,
        adapter,
        configId,
        activeConfigId,
        configHash,
        entryConfigHash,
        stateHash,
        tokens,
        balances: cash.map((x) => BigInt(`0x${x}`)) as unknown as [
          bigint,
          bigint,
        ],
        walletBalances: [
          BigInt(`0x${wallet?.[0][0] ?? "0"}`),
          BigInt(`0x${wallet?.[2][0] ?? "0"}`),
        ],
        allowances: [
          BigInt(`0x${wallet?.[1][0] ?? "0"}`),
          BigInt(`0x${wallet?.[3][0] ?? "0"}`),
        ],
        entryPaused,
        keeper: addr(values[12], true),
        keeperExpiresAt: BigInt(`0x${values[13]}`),
        pendingPlanHash: `0x${values[14]}`,
        pendingPlanKind: BigInt(`0x${values[15]}`),
        liquidity: BigInt(`0x${liquidity[0]}`),
        lower: signed(configuration[7]),
        upper: signed(configuration[8]),
        admission: admitted,
        revision: BigInt(`0x${admission[2]}`),
        entryAvailable,
        performanceFeeBps: BigInt(`0x${values[16]}`),
        keeperBounty: BigInt(`0x${values[17]}`),
        fingerprint: "",
      };
      assert(
        snapshot.performanceFeeBps === 0n &&
          snapshot.keeperBounty === 0n &&
          snapshot.pendingPlanKind <= 2n,
        "Unsupported fee or plan ABI.",
      );
      snapshot.fingerprint = [
        stateHash,
        runtimeHash,
        entryConfigHash,
        entryAvailable,
        ...snapshot.walletBalances,
        ...snapshot.allowances,
      ].join(":");
      return Object.freeze(snapshot);
    },
  };
}
export type CashPotAction =
  | { kind: "fundIdle"; amount0: string; amount1: string }
  | { kind: "collectFees" }
  | { kind: "pause"; paused: boolean }
  | { kind: "revokeKeeper" }
  | {
      kind: "exitAll";
      minPrincipal0: string;
      minPrincipal1: string;
      minTotal0: string;
      minTotal1: string;
    };
export interface ReviewedIntent {
  readonly label: string;
  readonly transaction: Readonly<{
    from: string;
    to: string;
    data: Hex;
    value: "0x0";
    chainId: "0x7a69";
    gas: Hex;
    gasPrice: Hex;
  }>;
  readonly state: CashPotSnapshot;
  readonly createdAt: number;
  readonly deadline: number;
  readonly invalidation: number;
}
export function localWriteBlock(
  config: CashPotConfig,
  snapshot: CashPotSnapshot,
  account: string | null,
  chainId: number | null,
): string | null {
  if (
    !isLoopbackUrl(config.rpcUrl) ||
    snapshot.chainId !== 31337 ||
    chainId !== 31337
  )
    return "Wallet execution requires chain 31337 and an explicit loopback RPC.";
  if (!snapshot.verifiedRuntime)
    return "Execution requires the trusted local position runtime hash.";
  if (!account || account.toLowerCase() !== snapshot.owner)
    return "Only the immutable position owner can execute.";
  return null;
}
/** Each review authorizes exactly one transaction. Funding approvals require fresh separate reviews. */
export function createCashPotExecutor(
  reader: CashPotReader,
  provider: Eip1193Provider,
) {
  const wallet = createReadOnlyEip1193Adapter(provider);
  let invalidation = 0;
  const consumed = new WeakSet<ReviewedIntent>();
  const issued = new WeakSet<ReviewedIntent>();
  let unresolvedHash: string | null = null;
  let unresolvedIntent: ReviewedIntent | null = null;
  let inFlight = false;
  const invalidate = () => {
    invalidation++;
  };
  provider.on?.("accountsChanged", invalidate);
  provider.on?.("chainChanged", invalidate);
  provider.on?.("disconnect", invalidate);
  const off = () => {
    provider.removeListener?.("accountsChanged", invalidate);
    provider.removeListener?.("chainChanged", invalidate);
    provider.removeListener?.("disconnect", invalidate);
  };
  async function context() {
    const session = await wallet.readSession();
    const state = await reader.read(session.account);
    const reason = localWriteBlock(
      reader.config,
      state,
      session.account,
      session.chainId,
    );
    assert(!reason, reason ?? "Execution unavailable.");
    const [walletBlock, genesis, walletGenesis, walletCode] = await Promise.all(
      [
        provider.request({
          method: "eth_getBlockByNumber",
          params: [state.block, false],
        }),
        reader.rpc("eth_getBlockByNumber", ["0x0", false]),
        provider.request({
          method: "eth_getBlockByNumber",
          params: ["0x0", false],
        }),
        provider.request({
          method: "eth_getCode",
          params: [state.position, state.block],
        }),
      ],
    );
    assert(
      (walletBlock as Record<string, unknown>)?.hash === state.blockHash,
      "Wallet and read RPC do not share the same canonical local block.",
    );
    assert(
      typeof (genesis as Record<string, unknown>)?.hash === "string" &&
        (genesis as Record<string, unknown>).hash ===
          (walletGenesis as Record<string, unknown>)?.hash,
      "Wallet and read RPC genesis mismatch.",
    );
    assert(
      typeof walletCode === "string" &&
        keccak(walletCode) === state.runtimeHash,
      "Wallet position runtime mismatch.",
    );
    return { session, state };
  }
  async function verifyReceipt(
    intent: ReviewedIntent,
    hash: string,
    receipt: Record<string, unknown>,
  ): Promise<boolean> {
    assert(
      (receipt.status === "0x1" || receipt.status === "0x0") &&
        typeof receipt.blockNumber === "string" &&
        /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(receipt.blockNumber) &&
        typeof receipt.blockHash === "string" &&
        /^0x[0-9a-f]{64}$/i.test(receipt.blockHash) &&
        receipt.transactionHash?.toString().toLowerCase() ===
          hash.toLowerCase() &&
        receipt.from?.toString().toLowerCase() ===
          intent.transaction.from.toLowerCase() &&
        receipt.to?.toString().toLowerCase() ===
          intent.transaction.to.toLowerCase(),
      "Transaction reverted or receipt identity mismatch.",
    );
    const tx = (await reader.rpc("eth_getTransactionByHash", [hash])) as Record<
      string,
      unknown
    >;
    assert(
      tx &&
        tx.hash?.toString().toLowerCase() === hash.toLowerCase() &&
        tx.blockHash === receipt.blockHash &&
        tx.blockNumber === receipt.blockNumber &&
        tx.from?.toString().toLowerCase() ===
          intent.transaction.from.toLowerCase() &&
        tx.to?.toString().toLowerCase() ===
          intent.transaction.to.toLowerCase() &&
        tx.input?.toString().toLowerCase() === intent.transaction.data &&
        BigInt(String(tx.value)) === 0n &&
        BigInt(String(tx.chainId)) === 31337n &&
        BigInt(String(tx.gas)) === BigInt(intent.transaction.gas) &&
        BigInt(String(tx.gasPrice)) === BigInt(intent.transaction.gasPrice),
      "Mined transaction differs from reviewed intent.",
    );
    const canonical = (await reader.rpc("eth_getBlockByNumber", [
      receipt.blockNumber,
      false,
    ])) as Record<string, unknown>;
    assert(
      typeof canonical?.hash === "string" &&
        /^0x[0-9a-f]{64}$/i.test(canonical.hash) &&
        canonical.hash === receipt.blockHash,
      "Receipt block is no longer canonical.",
    );
    return receipt.status === "0x1";
  }
  return {
    dispose: () => {
      invalidate();
      off();
    },
    invalidate,
    pendingHash: () => unresolvedHash,
    async recoverPending(): Promise<string | null> {
      assert(!inFlight, "A local wallet request is already in progress.");
      assert(
        unresolvedHash && unresolvedIntent,
        "No submitted receipt is awaiting verification.",
      );
      inFlight = true;
      try {
        const chain = await reader.rpc("eth_chainId", []);
        assert(
          chain === "0x7a69",
          "Recovery requires the original local chain 31337.",
        );
        const hash = unresolvedHash,
          intent = unresolvedIntent;
        const receipt = (await reader.rpc("eth_getTransactionReceipt", [
          hash,
        ])) as Record<string, unknown> | null;
        if (!receipt) return null;
        const successful = await verifyReceipt(intent, hash, receipt);
        unresolvedHash = null;
        unresolvedIntent = null;
        assert(
          successful,
          "Transaction reverted. Receipt verified; refresh and review fresh state before retrying.",
        );
        return hash;
      } finally {
        inFlight = false;
        invalidate();
      }
    },
    async review(action: CashPotAction): Promise<ReviewedIntent> {
      assert(!inFlight, "A local wallet request is already in progress.");
      assert(
        !unresolvedHash,
        `A submitted transaction still needs independent receipt verification: ${unresolvedHash}.`,
      );
      invalidate();
      const version = invalidation;
      const { session, state } = await context();
      assert(
        Date.now() - state.observedAt <= 30_000 &&
          Math.abs(Date.now() / 1000 - state.timestamp) <= 120,
        "Local block is stale.",
      );
      const deadline = state.timestamp + 300;
      let label: string = action.kind,
        to = state.position,
        data: Hex;
      if (action.kind === "fundIdle") {
        assert(
          state.entryAvailable,
          "New entries are paused or admission/entry policy is unavailable.",
        );
        const amounts = [rawAmount(action.amount0), rawAmount(action.amount1)];
        assert(
          amounts.some((x) => x > 0n),
          "Enter a positive raw funding amount.",
        );
        assert(
          amounts.every((x, i) => x <= state.walletBalances[i]),
          "Funding exceeds wallet token balance.",
        );
        const index = amounts.findIndex(
          (x, i) => x > 0n && state.allowances[i] !== x,
        );
        if (index >= 0) {
          to = state.tokens[index];
          const reset = state.allowances[index] > 0n;
          const amount = reset ? 0n : amounts[index];
          label = `${reset ? "Reset" : "Approve exact"} token ${index} allowance: ${amount} raw; spender ${state.position}`;
          data = encode("approve(address,uint256)", [state.position, amount]);
        } else {
          label = `Fund idle: ${amounts[0]} / ${amounts[1]} raw (no liquidity deployment)`;
          data = encode("fundIdle(uint128,uint128,uint256,bytes32)", [
            ...amounts,
            BigInt(deadline),
            state.entryConfigHash,
          ]);
        }
      } else if (action.kind === "collectFees") {
        label = "Collect venue fees into position idle balances";
        data = encode("collectFees(uint256,bytes32)", [
          BigInt(deadline),
          state.configHash,
        ]);
      } else if (action.kind === "pause") {
        assert(
          action.paused || state.admission,
          "Entry admission unavailable.",
        );
        label = action.paused
          ? "Pause new entries"
          : "Resume new entries (policy rechecked)";
        data = encode("setEntryPaused(bool)", [action.paused]);
      } else if (action.kind === "revokeKeeper") {
        label = "Revoke keeper and invalidate pending plan";
        data = encode("revokeKeeper()");
      } else {
        const amounts = [
          rawAmount(action.minPrincipal0),
          rawAmount(action.minPrincipal1),
          rawAmount(action.minTotal0, 256),
          rawAmount(action.minTotal1, 256),
        ];
        label = `Exit all to immutable owner ${state.owner}; principal minima ${amounts[0]} / ${amounts[1]}, total minima ${amounts[2]} / ${amounts[3]} raw`;
        data = encode(
          "exitAll(uint128,uint128,uint256,uint256,uint256,bytes32)",
          [...amounts, BigInt(deadline), state.configHash],
        );
      }
      const base = {
        from: session.account!,
        to,
        data,
        value: "0x0" as const,
        chainId: "0x7a69" as const,
      };
      const [gasEstimate, gasPrice] = await Promise.all([
        reader.rpc("eth_estimateGas", [base, state.block]),
        reader.rpc("eth_gasPrice", []),
      ]);
      assert(
        typeof gasEstimate === "string" &&
          /^0x[0-9a-f]+$/i.test(gasEstimate) &&
          typeof gasPrice === "string" &&
          /^0x[0-9a-f]+$/i.test(gasPrice),
        "Local gas/fee estimate unavailable.",
      );
      const gas = (BigInt(gasEstimate) * 120n) / 100n;
      assert(
        gas > 0n &&
          gas <= 30_000_000n &&
          BigInt(gasPrice) <= 1_000_000_000_000n,
        "Local gas/fee estimate outside allowed bounds.",
      );
      const transaction = Object.freeze({
        ...base,
        gas: `0x${gas.toString(16)}` as Hex,
        gasPrice: gasPrice.toLowerCase() as Hex,
      });
      const simulated = await reader.rpc("eth_call", [
        transaction,
        state.block,
      ]);
      assert(
        simulated === "0x" ||
          (to !== state.position && simulated === `0x${word(true)}`),
        "Simulation returned false or did not match current ABI.",
      );
      assert(
        (await provider.request({
          method: "eth_call",
          params: [transaction, state.block],
        })) === simulated,
        "Wallet simulation differs from read RPC.",
      );
      assert(version === invalidation, "Wallet changed during simulation.");
      const intent = Object.freeze({
        label,
        transaction,
        state,
        createdAt: Date.now(),
        deadline,
        invalidation: version,
      });
      issued.add(intent);
      return intent;
    },
    async submit(intent: ReviewedIntent): Promise<string> {
      assert(!inFlight, "A local wallet request is already in progress.");
      assert(
        issued.has(intent),
        "Unknown review; prepare an exact action first.",
      );
      assert(
        !consumed.has(intent),
        "Review was already consumed; review again.",
      );
      consumed.add(intent);
      inFlight = true;
      try {
        assert(
          intent.invalidation === invalidation &&
            Date.now() - intent.createdAt <= 30_000,
          "Review expired or wallet changed; review again.",
        );
        const { session, state } = await context();
        assert(
          session.account?.toLowerCase() ===
            intent.transaction.from.toLowerCase() &&
            state.fingerprint === intent.state.fingerprint &&
            state.timestamp <= intent.deadline &&
            Math.abs(Date.now() / 1000 - state.timestamp) <= 120,
          "State or account changed after simulation; review again.",
        );
        const simulated = await reader.rpc("eth_call", [
          intent.transaction,
          state.block,
        ]);
        assert(
          simulated === "0x" ||
            (intent.transaction.to !== state.position &&
              simulated === `0x${word(true)}`),
          "Fresh simulation failed.",
        );
        assert(
          (await provider.request({
            method: "eth_call",
            params: [intent.transaction, state.block],
          })) === simulated,
          "Fresh wallet simulation differs from read RPC.",
        );
        const gasEstimate = await reader.rpc("eth_estimateGas", [
          intent.transaction,
          state.block,
        ]);
        assert(
          typeof gasEstimate === "string" &&
            BigInt(gasEstimate) <= BigInt(intent.transaction.gas),
          "Gas changed beyond the reviewed budget; review again.",
        );
        const latestSession = await wallet.readSession();
        assert(
          latestSession.chainId === 31337 &&
            latestSession.account?.toLowerCase() ===
              intent.transaction.from.toLowerCase() &&
            intent.invalidation === invalidation,
          "Wallet changed after simulation.",
        );
        const walletBlock = (await provider.request({
          method: "eth_getBlockByNumber",
          params: [state.block, false],
        })) as Record<string, unknown>;
        assert(
          walletBlock?.hash === state.blockHash &&
            intent.invalidation === invalidation,
          "Wallet RPC changed after simulation.",
        );
        const hash = await provider.request({
          method: "eth_sendTransaction",
          params: [intent.transaction],
        });
        assert(
          typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash),
          "Wallet returned an invalid transaction hash.",
        );
        unresolvedHash = hash;
        unresolvedIntent = intent;
        for (let attempt = 0; attempt < 30; attempt++) {
          const receipt = (await reader.rpc("eth_getTransactionReceipt", [
            hash,
          ])) as Record<string, unknown> | null;
          if (receipt) {
            const successful = await verifyReceipt(intent, hash, receipt);
            assert(
              intent.invalidation === invalidation,
              "Wallet changed while pending; verify the receipt independently.",
            );
            unresolvedHash = null;
            unresolvedIntent = null;
            assert(
              successful,
              "Transaction reverted. Review fresh state before retrying.",
            );
            return hash;
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        return fail(
          `Receipt pending for ${hash}; refresh and verify before any new action.`,
        );
      } finally {
        inFlight = false;
        invalidate();
      }
    },
  };
}
