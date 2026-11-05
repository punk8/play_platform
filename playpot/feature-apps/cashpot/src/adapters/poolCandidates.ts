import { keccak_256 } from "@noble/hashes/sha3.js";
import type {
  Address,
  PoolCandidateActions,
  PoolCandidateCurrency,
  PoolCandidateDescriptor,
  PoolCandidateHash,
  PoolCandidateIdentity,
  PoolCandidateKey,
  PoolCandidateObservation,
  PoolCandidateObservedState,
  PoolCandidateSnapshot,
  PoolHookFeeObservation,
} from "../domain";

const ACTIONS = [
  "deposit",
  "redeemInKind",
  "zap",
  "rebalance",
  "claimRewards",
] as const;
const IDENTITY_KEYS = [
  "candidateId",
  "configVersion",
  "classification",
  "chainId",
  "poolManager",
  "stateView",
  "poolId",
  "poolKey",
  "currencies",
  "admission",
  "source",
  "executionAllowed",
  "actions",
];
const UINT256_MAX = (1n << 256n) - 1n;
const MAX_RESPONSE_BYTES = 262144;
export const POOL_OBSERVATION_MAX_AGE_MS = 30_000;

export class PoolCandidateReadError extends Error {
  constructor(
    public readonly code: "network" | "http" | "unavailable" | "schema",
    message: string,
  ) {
    super(message);
    this.name = "PoolCandidateReadError";
  }
}

function requireValue(condition: unknown): asserts condition {
  if (!condition)
    throw new PoolCandidateReadError(
      "schema",
      "Pool candidate data did not match the expected read-only schema.",
    );
}
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  const result = value as Record<string, unknown>;
  requireValue(
    Object.keys(result).length === keys.length &&
      keys.every((key) => Object.hasOwn(result, key)),
  );
  return result;
}
function text(value: unknown, pattern: RegExp): string {
  requireValue(typeof value === "string" && pattern.test(value));
  return value;
}
function raw(value: unknown, max = UINT256_MAX): string {
  const result = text(value, /^(0|[1-9][0-9]{0,77})$/);
  requireValue(BigInt(result) <= max);
  return result;
}
function integer(value: unknown, min: number, max: number): number {
  requireValue(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
  );
  return value;
}
function address(value: unknown): Address {
  const result = text(value, /^0x[0-9a-fA-F]{40}$/).toLowerCase();
  requireValue(!/^0x0{40}$/.test(result));
  return result as Address;
}
function hash(value: unknown, nonzero = true): PoolCandidateHash {
  const result = text(value, /^0x[0-9a-fA-F]{64}$/).toLowerCase();
  requireValue(!nonzero || !/^0x0{64}$/.test(result));
  return result as PoolCandidateHash;
}
function identifier(value: unknown): string {
  return text(value, /^[a-zA-Z0-9_.:-]{1,128}$/);
}
function timestamp(value: unknown): string {
  const result = text(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/,
  );
  requireValue(
    Number.isFinite(Date.parse(result)) &&
      new Date(result).toISOString().replace(".000Z", "Z") ===
        result.replace(".000Z", "Z"),
  );
  return result;
}
function publicUrl(value: unknown): string {
  requireValue(typeof value === "string" && value.length <= 2048);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    requireValue(false);
  }
  requireValue(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );
  return url.href;
}
function reasons(
  value: unknown,
  required: readonly string[] = [],
): readonly string[] {
  requireValue(Array.isArray(value) && value.length <= 64);
  const result = value.map((item) => text(item, /^[A-Z][A-Z0-9_]{0,127}$/));
  requireValue(
    new Set(result).size === result.length &&
      required.every((code) => result.includes(code)),
  );
  return result;
}
function actions(
  value: unknown,
  requiredReasons: readonly string[] = [],
): PoolCandidateActions {
  const input = object(value, ACTIONS);
  return Object.fromEntries(
    ACTIONS.map((name) => {
      const action = object(input[name], ["allowed", "reasons", "validUntil"]);
      requireValue(action.allowed === false && action.validUntil === null);
      return [
        name,
        {
          allowed: false,
          reasons: reasons(action.reasons, [
            "EXECUTION_DISABLED",
            ...requiredReasons,
          ]),
          validUntil: null,
        },
      ];
    }),
  ) as PoolCandidateActions;
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Ethereum Keccak over abi.encode(PoolKey); never SHA3-256. */
function poolIdFor(key: PoolCandidateKey): PoolCandidateHash {
  const encoded = [
    key.currency0.slice(2),
    key.currency1.slice(2),
    BigInt(key.fee).toString(16),
    BigInt(key.tickSpacing).toString(16),
    key.hooks.slice(2),
  ]
    .map((word) => word.padStart(64, "0"))
    .join("");
  const bytes = Uint8Array.from(encoded.match(/../g)!, (pair) =>
    Number.parseInt(pair, 16),
  );
  return `0x${Array.from(keccak_256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
function poolKey(value: unknown): PoolCandidateKey {
  const key = object(value, [
    "currency0",
    "currency1",
    "fee",
    "tickSpacing",
    "hooks",
  ]);
  const currency0 = address(key.currency0),
    currency1 = address(key.currency1);
  requireValue(BigInt(currency0) < BigInt(currency1) && key.fee === "8388608");
  return {
    currency0,
    currency1,
    fee: "8388608",
    tickSpacing: integer(key.tickSpacing, 1, 32767),
    hooks: address(key.hooks),
  };
}
function currency(
  value: unknown,
  expectedAddress: Address,
): PoolCandidateCurrency {
  const data = object(value, [
    "address",
    "symbol",
    "decimals",
    "kind",
    "admission",
    "reasons",
  ]);
  requireValue(
    address(data.address) === expectedAddress &&
      (data.kind === "stock-token" || data.kind === "quote-token") &&
      data.admission === "unresolved",
  );
  const unresolved = reasons(data.reasons);
  requireValue(unresolved.length > 0);
  return {
    address: expectedAddress,
    symbol: text(data.symbol, /^[A-Z][A-Z0-9.-]{0,31}$/),
    decimals: raw(data.decimals, 36n),
    kind: data.kind,
    admission: "unresolved",
    reasons: unresolved,
  };
}
function identity(data: Record<string, unknown>): PoolCandidateIdentity {
  const key = poolKey(data.poolKey),
    poolManager = address(data.poolManager),
    stateView = address(data.stateView);
  const poolId = hash(data.poolId),
    chainId = raw(data.chainId, BigInt(Number.MAX_SAFE_INTEGER));
  requireValue(
    chainId !== "0" &&
      poolIdFor(key) === poolId &&
      data.classification === "existing-pool-candidate" &&
      data.executionAllowed === false,
  );
  requireValue(
    new Set([poolManager, stateView, key.hooks, key.currency0, key.currency1])
      .size === 5,
  );
  requireValue(Array.isArray(data.currencies) && data.currencies.length === 2);
  const currencies: [PoolCandidateCurrency, PoolCandidateCurrency] = [
    currency(data.currencies[0], key.currency0),
    currency(data.currencies[1], key.currency1),
  ];
  requireValue(currencies[0].kind !== currencies[1].kind);
  const admission = object(data.admission, ["status", "reasons"]),
    source = object(data.source, ["url", "observedAt", "evidencePath"]);
  requireValue(admission.status === "unresolved");
  const unresolved = reasons(admission.reasons);
  requireValue(unresolved.length > 0);
  return {
    candidateId: identifier(data.candidateId),
    configVersion: identifier(data.configVersion),
    classification: "existing-pool-candidate",
    chainId,
    poolManager,
    stateView,
    poolId,
    poolKey: key,
    currencies,
    admission: { status: "unresolved", reasons: unresolved },
    source: {
      url: publicUrl(source.url),
      observedAt: timestamp(source.observedAt),
      evidencePath: text(
        source.evidencePath,
        /^ops\/evidence\/[a-zA-Z0-9_-]+\.json$/,
      ),
    },
    executionAllowed: false,
    actions: actions(data.actions, ["POOL_CANDIDATE_NOT_ADMITTED"]),
  };
}
function descriptor(value: unknown): PoolCandidateDescriptor {
  const data = object(value, [...IDENTITY_KEYS, "schemaVersion", "sourceKind"]);
  requireValue(
    data.schemaVersion === "alm.pool-candidate-descriptor.v1" &&
      data.sourceKind === "qualified-reference",
  );
  return {
    ...identity(data),
    schemaVersion: "alm.pool-candidate-descriptor.v1",
    sourceKind: "qualified-reference",
  };
}
function envelope(value: unknown) {
  const result = object(value, [
    "schemaVersion",
    "provenance",
    "snapshot",
    "configVersion",
    "reasons",
    "actions",
    "data",
  ]);
  requireValue(result.schemaVersion === "alm.read.v1");
  actions(result.actions, reasons(result.reasons));
  return result;
}

export function parsePoolCandidateListResponse(
  value: unknown,
): readonly PoolCandidateDescriptor[] {
  const outer = envelope(value);
  requireValue(
    outer.provenance === "unavailable" &&
      outer.snapshot === null &&
      outer.configVersion === null,
  );
  reasons(outer.reasons, ["POOL_CANDIDATE_NOT_ADMITTED"]);
  const data = object(outer.data, ["candidates"]);
  requireValue(Array.isArray(data.candidates) && data.candidates.length <= 16);
  const candidates = data.candidates.map(descriptor);
  requireValue(
    new Set(candidates.map((candidate) => candidate.candidateId)).size ===
      candidates.length,
  );
  requireValue(
    new Set(
      candidates.map(
        (candidate) =>
          `${candidate.chainId}:${candidate.poolManager}:${candidate.poolId}`,
      ),
    ).size === candidates.length,
  );
  return freeze(candidates);
}

function snapshot(value: unknown, chainId: string): PoolCandidateSnapshot {
  const data = object(value, [
    "chainId",
    "blockNumber",
    "blockHash",
    "parentHash",
    "blockTimestamp",
    "observedAt",
    "sourceUpdatedAt",
    "finality",
    "canonical",
    "freshness",
    "source",
    "verification",
  ]);
  const chain = integer(data.chainId, 1, Number.MAX_SAFE_INTEGER);
  requireValue(
    String(chain) === chainId &&
      data.finality === "observed" &&
      data.canonical === "verified" &&
      data.verification === "single-provider-block-reread" &&
      (data.freshness === "current" || data.freshness === "stale"),
  );
  const blockTimestamp = timestamp(data.blockTimestamp),
    observedAt = timestamp(data.observedAt),
    sourceUpdatedAt = timestamp(data.sourceUpdatedAt);
  requireValue(
    Date.parse(observedAt) >= Date.parse(blockTimestamp) &&
      Date.parse(sourceUpdatedAt) === Date.parse(blockTimestamp),
  );
  return {
    chainId: chain,
    blockNumber: raw(data.blockNumber),
    blockHash: hash(data.blockHash),
    parentHash: hash(data.parentHash, false),
    blockTimestamp,
    observedAt,
    sourceUpdatedAt,
    finality: "observed",
    canonical: "verified",
    freshness: data.freshness,
    source: publicUrl(data.source),
    verification: "single-provider-block-reread",
  };
}
function hookFee(value: unknown): PoolHookFeeObservation {
  const data = object(value, ["valueRaw", "percent", "status", "reasonCodes"]),
    codes = reasons(data.reasonCodes);
  if (data.status === "unavailable") {
    requireValue(
      data.valueRaw === null && data.percent === null && codes.length > 0,
    );
    return {
      status: "unavailable",
      valueRaw: null,
      percent: null,
      reasonCodes: codes,
    };
  }
  requireValue(data.status === "observed" && codes.length === 0);
  const valueRaw = raw(data.valueRaw, 1000000n),
    amount = BigInt(valueRaw);
  const fraction = (amount % 10000n)
    .toString()
    .padStart(4, "0")
    .replace(/0+$/, "");
  const percent = `${amount / 10000n}${fraction ? `.${fraction}` : ""}`;
  requireValue(data.percent === percent);
  return { status: "observed", valueRaw, percent, reasonCodes: [] };
}
function observedState(
  value: unknown,
  candidate: PoolCandidateIdentity,
  boundSnapshot: PoolCandidateSnapshot,
): PoolCandidateObservedState {
  const data = object(value, [
    "initialized",
    "sqrtPriceX96",
    "tick",
    "activeLiquidityRaw",
    "readBinding",
    "fees",
    "runtimeCodeSha256",
    "managerBindings",
  ]);
  const sqrtPriceX96 = raw(data.sqrtPriceX96, (1n << 160n) - 1n),
    sqrt = BigInt(sqrtPriceX96),
    activeLiquidityRaw = raw(data.activeLiquidityRaw, (1n << 128n) - 1n),
    tick = integer(data.tick, -887272, 887272);
  requireValue(
    typeof data.initialized === "boolean" && data.initialized === (sqrt !== 0n),
  );
  requireValue(
    sqrt === 0n
      ? tick === 0 && activeLiquidityRaw === "0"
      : sqrt >= 4295128739n &&
          sqrt < 1461446703485210103287273052203988822378723970342n,
  );
  const binding = object(data.readBinding, ["blockHash", "blockTagMethod"]);
  requireValue(
    hash(binding.blockHash) === boundSnapshot.blockHash &&
      binding.blockTagMethod === "eip1898-requireCanonical",
  );
  const runtimes = object(data.runtimeCodeSha256, [
      "poolManager",
      "stateView",
      "hooks",
    ]),
    managers = object(data.managerBindings, ["stateView", "hooks"]);
  requireValue(
    address(managers.stateView) === candidate.poolManager &&
      address(managers.hooks) === candidate.poolManager,
  );
  const fees = object(data.fees, [
    "unit",
    "storedLpFeeRaw",
    "protocolFeePackedRaw",
    "protocolFeeEncoding",
    "dynamic",
    "currentHookFee",
    "quoteType",
    "executionFeeRaw",
    "feeSource",
    "reasonCodes",
  ]);
  requireValue(
    fees.unit === "millionths" &&
      fees.dynamic === true &&
      fees.protocolFeeEncoding === "packed-directional-12-bit" &&
      fees.quoteType === "mutable-block-observation" &&
      fees.executionFeeRaw === null,
  );
  const storedLpFeeRaw = raw(fees.storedLpFeeRaw, 1000000n),
    protocolFeePackedRaw = raw(fees.protocolFeePackedRaw, (1n << 24n) - 1n),
    packed = BigInt(protocolFeePackedRaw);
  requireValue((packed & 4095n) <= 1000n && packed >> 12n <= 1000n);
  const source = object(fees.feeSource, [
    "kind",
    "address",
    "signature",
    "unit",
  ]);
  requireValue(
    source.kind === "hook-currentFee" &&
      address(source.address) === candidate.poolKey.hooks &&
      source.signature === "currentFee(bytes32,bool)" &&
      source.unit === "millionths",
  );
  const directional = object(fees.currentHookFee, ["zeroForOne", "oneForZero"]);
  const currentHookFee = {
    zeroForOne: hookFee(directional.zeroForOne),
    oneForZero: hookFee(directional.oneForZero),
  };
  const feeReasons = reasons(fees.reasonCodes, [
    "DYNAMIC_HOOK_FEE_OVERRIDE",
    "TOTAL_EXECUTION_FEE_NOT_QUOTED",
  ]);
  if (Object.values(currentHookFee).some((fee) => fee.status === "unavailable"))
    requireValue(feeReasons.includes("HOOK_FEE_UNAVAILABLE"));
  return {
    initialized: data.initialized,
    sqrtPriceX96,
    tick,
    activeLiquidityRaw,
    readBinding: {
      blockHash: boundSnapshot.blockHash,
      blockTagMethod: "eip1898-requireCanonical",
    },
    runtimeCodeSha256: {
      poolManager: hash(runtimes.poolManager),
      stateView: hash(runtimes.stateView),
      hooks: hash(runtimes.hooks),
    },
    managerBindings: {
      stateView: candidate.poolManager,
      hooks: candidate.poolManager,
    },
    fees: {
      unit: "millionths",
      storedLpFeeRaw,
      protocolFeePackedRaw,
      protocolFeeEncoding: "packed-directional-12-bit",
      dynamic: true,
      currentHookFee,
      feeSource: {
        kind: "hook-currentFee",
        address: candidate.poolKey.hooks,
        signature: "currentFee(bytes32,bool)",
        unit: "millionths",
      },
      quoteType: "mutable-block-observation",
      executionFeeRaw: null,
      reasonCodes: feeReasons,
    },
  };
}

export function parsePoolCandidateObservationResponse(
  value: unknown,
  expected: PoolCandidateDescriptor,
): PoolCandidateObservation {
  const expectedCandidate = descriptor(expected),
    outer = envelope(value);
  const data = object(outer.data, [
    ...IDENTITY_KEYS,
    "schemaVersion",
    "provenance",
    "status",
    "snapshot",
    "observation",
    "reasonCodes",
  ]);
  requireValue(data.schemaVersion === "alm.pool-candidate.v1");
  const candidate = identity(data);
  for (const key of IDENTITY_KEYS.filter((key) => key !== "actions"))
    requireValue(
      same(
        candidate[key as keyof PoolCandidateIdentity],
        expectedCandidate[key as keyof PoolCandidateIdentity],
      ),
    );
  const required = [
    ...candidate.admission.reasons,
    ...candidate.currencies.flatMap((item) => item.reasons),
    "POOL_CANDIDATE_NOT_ADMITTED",
    "EXECUTION_DISABLED",
  ];
  const reasonCodes = reasons(data.reasonCodes, required);
  requireValue(
    outer.configVersion === candidate.configVersion &&
      outer.provenance === data.provenance,
  );
  reasons(outer.reasons, reasonCodes);
  const common = {
    ...candidate,
    schemaVersion: "alm.pool-candidate.v1" as const,
    reasonCodes,
  };
  if (data.status === "unavailable") {
    requireValue(
      data.provenance === "unavailable" &&
        data.snapshot === null &&
        outer.snapshot === null &&
        data.observation === null,
    );
    requireValue(reasonCodes.includes("POOL_OBSERVATION_UNAVAILABLE"));
    return freeze({
      ...common,
      status: "unavailable",
      provenance: "unavailable",
      snapshot: null,
      observation: null,
    });
  }
  requireValue(data.status === "observed" && data.provenance === "chain");
  const boundSnapshot = snapshot(data.snapshot, candidate.chainId),
    outerSnapshot = snapshot(outer.snapshot, candidate.chainId);
  requireValue(
    same(boundSnapshot, outerSnapshot) &&
      Date.parse(candidate.source.observedAt) <=
        Date.parse(boundSnapshot.observedAt),
  );
  const observation = observedState(data.observation, candidate, boundSnapshot);
  if (boundSnapshot.freshness === "stale")
    requireValue(reasonCodes.includes("DATA_STALE"));
  if (!observation.initialized)
    requireValue(reasonCodes.includes("POOL_NOT_INITIALIZED"));
  if (
    Object.values(observation.fees.currentHookFee).some(
      (fee) => fee.status === "unavailable",
    )
  )
    requireValue(reasonCodes.includes("HOOK_FEE_UNAVAILABLE"));
  return freeze({
    ...common,
    status: "observed",
    provenance: "chain",
    snapshot: boundSnapshot,
    observation,
  });
}

/** UI freshness only: never upgrades stale server data or authorizes any action. */
export function getPoolObservationFreshness(
  value: PoolCandidateObservation,
  nowMs = Date.now(),
): "current" | "stale" | "unavailable" {
  if (value.status === "unavailable") return "unavailable";
  const times = [
    value.snapshot.blockTimestamp,
    value.snapshot.sourceUpdatedAt,
    value.snapshot.observedAt,
  ].map(Date.parse);
  if (
    !Number.isFinite(nowMs) ||
    value.snapshot.freshness === "stale" ||
    times.some(
      (time) =>
        !Number.isFinite(time) ||
        nowMs < time ||
        nowMs - time >= POOL_OBSERVATION_MAX_AGE_MS,
    )
  )
    return "stale";
  return "current";
}

export interface PoolCandidateReadAdapter {
  listCandidates(
    signal?: AbortSignal,
  ): Promise<readonly PoolCandidateDescriptor[]>;
  observeCandidate(
    candidate: PoolCandidateDescriptor,
    signal?: AbortSignal,
  ): Promise<PoolCandidateObservation>;
}

export function createPoolCandidateAdapter({
  fetchImpl = fetch,
}: { fetchImpl?: typeof fetch } = {}): PoolCandidateReadAdapter {
  async function read(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(`/api/alm/v1/pool-candidates${path}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw new DOMException(
          "Pool candidate request cancelled.",
          "AbortError",
        );
      throw new PoolCandidateReadError(
        "network",
        "Pool research is unavailable. The read service could not be reached.",
      );
    }
    if (response.status !== 200 && response.status !== 503)
      throw new PoolCandidateReadError(
        "http",
        "The pool research request could not be completed.",
      );
    let body: unknown;
    try {
      requireValue(
        response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("application/json"),
      );
      const declaredLength = response.headers.get("content-length");
      requireValue(
        declaredLength === null ||
          (/^[0-9]+$/.test(declaredLength) &&
            Number(declaredLength) <= MAX_RESPONSE_BYTES),
      );
      requireValue(response.body !== null);
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let length = 0;
      const parts: string[] = [];
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          requireValue(length <= MAX_RESPONSE_BYTES);
          parts.push(decoder.decode(chunk.value, { stream: true }));
        }
        parts.push(decoder.decode());
        body = JSON.parse(parts.join(""));
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw new DOMException(
          "Pool candidate request cancelled.",
          "AbortError",
        );
      throw new PoolCandidateReadError(
        "schema",
        "Pool candidate data did not match the expected read-only schema.",
      );
    }
    return { status: response.status, body };
  }
  return {
    async listCandidates(signal) {
      const result = await read("", signal);
      if (result.status === 503) {
        envelope(result.body);
        throw new PoolCandidateReadError(
          "unavailable",
          "Pool research is temporarily unavailable.",
        );
      }
      return parsePoolCandidateListResponse(result.body);
    },
    async observeCandidate(candidate, signal) {
      const expected = descriptor(candidate);
      const result = await read(
        `/${encodeURIComponent(expected.candidateId)}/observation`,
        signal,
      );
      const observation = parsePoolCandidateObservationResponse(
        result.body,
        expected,
      );
      requireValue(
        result.status === (observation.status === "observed" ? 200 : 503),
      );
      return observation;
    },
  };
}
