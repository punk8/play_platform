import { describe, expect, it, vi } from "vitest";
// Test evidence only. Production adapters never import or fall back to this archive.
import archivedEvidence from "../test/pool-observation-2026-10-04.json";
import {
  createPoolCandidateAdapter,
  getPoolObservationFreshness,
  parsePoolCandidateListResponse,
  parsePoolCandidateObservationResponse,
  PoolCandidateReadError,
} from "./poolCandidates";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function observedResponse() {
  return clone(archivedEvidence.response);
}
function descriptorFixture() {
  const {
    snapshot: _snapshot,
    observation: _observation,
    reasonCodes: _reasons,
    status: _status,
    provenance: _provenance,
    ...identity
  } = observedResponse().data;
  return {
    ...identity,
    schemaVersion: "alm.pool-candidate-descriptor.v1",
    sourceKind: "qualified-reference",
  };
}
function listResponse() {
  const response = observedResponse();
  return {
    ...response,
    provenance: "unavailable",
    snapshot: null,
    configVersion: null,
    data: { candidates: [descriptorFixture()] },
  };
}
function expectedCandidate() {
  return parsePoolCandidateListResponse(listResponse())[0];
}
function setPath(
  value: unknown,
  path: readonly string[],
  replacement: unknown,
) {
  let current = value as Record<string, unknown>;
  for (const key of path.slice(0, -1))
    current = current[key] as Record<string, unknown>;
  current[path.at(-1)!] = replacement;
}
function addReason(
  response: ReturnType<typeof observedResponse>,
  reason: string,
) {
  response.reasons.push(reason);
  response.data.reasonCodes.push(reason);
  Object.values(response.actions).forEach((action) =>
    action.reasons.push(reason),
  );
}
function unavailableResponse() {
  const response = observedResponse();
  addReason(response, "POOL_OBSERVATION_UNAVAILABLE");
  for (const [path, replacement] of [
    [["provenance"], "unavailable"],
    [["snapshot"], null],
    [["data", "provenance"], "unavailable"],
    [["data", "status"], "unavailable"],
    [["data", "snapshot"], null],
    [["data", "observation"], null],
  ] as const)
    setPath(response, path, replacement);
  return response;
}
function httpResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("pool candidate parsing and identity", () => {
  it("verifies the archived complete PoolKey against its published Keccak PoolId", () => {
    const candidate = expectedCandidate();
    expect(candidate.poolId).toBe(archivedEvidence.response.data.poolId);
    expect(candidate.sourceKind).toBe("qualified-reference");
    expect(candidate.admission.status).toBe("unresolved");
    expect(candidate.executionAllowed).toBe(false);
    expect(Object.isFrozen(candidate.poolKey)).toBe(true);
    expect("metrics" in candidate).toBe(false);
  });

  it("keeps exact liquidity/block integers and distinguishes the dynamic marker from fee rates", () => {
    const result = parsePoolCandidateObservationResponse(
      observedResponse(),
      expectedCandidate(),
    );
    expect(result.status).toBe("observed");
    if (result.status !== "observed")
      throw new Error("Expected test observation");
    expect(result.snapshot.blockNumber).toBe("79556339");
    expect(result.observation.activeLiquidityRaw).toBe("3664583854706239161");
    expect(result.poolKey.fee).toBe("8388608");
    expect(result.observation.fees.storedLpFeeRaw).toBe("0");
    expect(result.observation.fees.currentHookFee.zeroForOne).toMatchObject({
      valueRaw: "250",
      percent: "0.025",
    });
    expect(result.observation.fees.executionFeeRaw).toBeNull();
    expect("tvlUsd" in result.observation).toBe(false);
    expect(Object.isFrozen(result.observation.fees)).toBe(true);
  });

  it.each([
    ["outer schema", ["schemaVersion"], "alm.read.v2"],
    ["promoted action", ["actions", "deposit", "allowed"], true],
    ["extra state", ["data", "tvlUsd"], 5000000],
    ["promoted execution", ["data", "executionAllowed"], true],
    ["promoted inner action", ["data", "actions", "zap", "allowed"], true],
    ["promoted admission", ["data", "admission", "status"], "approved"],
    ["candidate mismatch", ["data", "candidateId"], "other-candidate"],
    ["configuration mismatch", ["configVersion"], "next-version"],
    [
      "source injection",
      ["data", "source", "url"],
      "https://example.com/changed",
    ],
    [
      "secret-bearing source",
      ["data", "source", "url"],
      "https://example.com/?key=do-not-display",
    ],
    ["PoolId mismatch", ["data", "poolId"], `0x${"1".repeat(64)}`],
    ["PoolKey mismatch", ["data", "poolKey", "tickSpacing"], 20],
    [
      "currency crossbinding",
      ["data", "currencies", "0", "address"],
      archivedEvidence.response.data.poolKey.currency1,
    ],
    ["currency precision type", ["data", "currencies", "0", "decimals"], 18],
    ["wrong chain", ["data", "snapshot", "chainId"], 1],
    [
      "wrong snapshot hash",
      ["data", "snapshot", "blockHash"],
      `0x${"2".repeat(64)}`,
    ],
    [
      "wrong read binding",
      ["data", "observation", "readBinding", "blockHash"],
      `0x${"2".repeat(64)}`,
    ],
    ["noncanonical block", ["data", "snapshot", "blockNumber"], "079556339"],
    [
      "unsafe liquidity number",
      ["data", "observation", "activeLiquidityRaw"],
      3664583854706239161,
    ],
    [
      "liquidity overflow",
      ["data", "observation", "activeLiquidityRaw"],
      (1n << 128n).toString(),
    ],
    [
      "wrong manager",
      ["data", "observation", "managerBindings", "hooks"],
      archivedEvidence.response.data.stateView,
    ],
    [
      "dynamic marker treated as static",
      ["data", "observation", "fees", "dynamic"],
      false,
    ],
    [
      "fee source mismatch",
      ["data", "observation", "fees", "feeSource", "address"],
      archivedEvidence.response.data.stateView,
    ],
    [
      "fee percent mismatch",
      [
        "data",
        "observation",
        "fees",
        "currentHookFee",
        "zeroForOne",
        "percent",
      ],
      "0.25",
    ],
    [
      "invented execution fee",
      ["data", "observation", "fees", "executionFeeRaw"],
      "0",
    ],
    [
      "packed fee above directional cap",
      ["data", "observation", "fees", "protocolFeePackedRaw"],
      "1001",
    ],
  ] as const)("rejects %s", (_label, path, value) => {
    const response = observedResponse();
    setPath(response, path, value);
    expect(() =>
      parsePoolCandidateObservationResponse(response, expectedCandidate()),
    ).toThrow(PoolCandidateReadError);
  });

  it("rejects duplicate descriptors and malformed list action permissions", () => {
    const response = listResponse();
    response.data.candidates.push(descriptorFixture());
    expect(() => parsePoolCandidateListResponse(response)).toThrow(
      PoolCandidateReadError,
    );
    const action = listResponse();
    action.actions.rebalance.allowed = true;
    expect(() => parsePoolCandidateListResponse(action)).toThrow(
      PoolCandidateReadError,
    );
  });

  it("preserves unavailable hook quotes as null while retaining valid core observations", () => {
    const response = observedResponse();
    setPath(
      response,
      ["data", "observation", "fees", "currentHookFee", "zeroForOne"],
      {
        status: "unavailable",
        valueRaw: null,
        percent: null,
        reasonCodes: ["HOOK_FEE_UNAVAILABLE"],
      },
    );
    response.data.observation.fees.reasonCodes.push("HOOK_FEE_UNAVAILABLE");
    addReason(response, "HOOK_FEE_UNAVAILABLE");
    const result = parsePoolCandidateObservationResponse(
      response,
      expectedCandidate(),
    );
    expect(result.status).toBe("observed");
    if (result.status === "observed")
      expect(result.observation.fees.currentHookFee.zeroForOne).toMatchObject({
        status: "unavailable",
        valueRaw: null,
        percent: null,
      });
  });

  it("retains null unavailable state rather than archived values", () => {
    const result = parsePoolCandidateObservationResponse(
      unavailableResponse(),
      expectedCandidate(),
    );
    expect(result).toMatchObject({
      status: "unavailable",
      provenance: "unavailable",
      snapshot: null,
      observation: null,
      executionAllowed: false,
    });
    expect(getPoolObservationFreshness(result)).toBe("unavailable");
  });
});

describe("source-time UX freshness", () => {
  it("uses an exclusive 30-second source/block age and never refreshes age on fetch", () => {
    const result = parsePoolCandidateObservationResponse(
      observedResponse(),
      expectedCandidate(),
    );
    const blockTime = Date.parse(
      archivedEvidence.response.snapshot.blockTimestamp,
    );
    expect(getPoolObservationFreshness(result, blockTime + 29999)).toBe(
      "current",
    );
    expect(getPoolObservationFreshness(result, blockTime + 30000)).toBe(
      "stale",
    );
    expect(getPoolObservationFreshness(result, blockTime + 3600000)).toBe(
      "stale",
    );
    expect(getPoolObservationFreshness(result, blockTime - 1)).toBe("stale");
  });

  it("does not upgrade a stale server declaration even with a favorable client clock", () => {
    const response = observedResponse();
    response.snapshot.freshness = "stale";
    response.data.snapshot.freshness = "stale";
    addReason(response, "DATA_STALE");
    const result = parsePoolCandidateObservationResponse(
      response,
      expectedCandidate(),
    );
    expect(
      getPoolObservationFreshness(
        result,
        Date.parse(response.snapshot.observedAt),
      ),
    ).toBe("stale");
  });
});

describe("read-only browser adapter", () => {
  it("uses only same-origin GET endpoints and forwards cancellation without exposing RPC options", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(httpResponse(listResponse()))
      .mockResolvedValueOnce(httpResponse(observedResponse()));
    const controller = new AbortController(),
      adapter = createPoolCandidateAdapter({ fetchImpl });
    const candidates = await adapter.listCandidates(controller.signal);
    await adapter.observeCandidate(candidates[0], controller.signal);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "/api/alm/v1/pool-candidates",
      "/api/alm/v1/pool-candidates/fables-spy-usdg-mainnet/observation",
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
        credentials: "same-origin",
      });
      expect(init?.body).toBeUndefined();
    }
  });

  it("returns a validated 503 observation as unavailable with no fallback", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(httpResponse(unavailableResponse(), 503));
    const result = await createPoolCandidateAdapter({
      fetchImpl,
    }).observeCandidate(expectedCandidate());
    expect(result.status).toBe("unavailable");
    expect(result.observation).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects observed data smuggled under HTTP 503", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(httpResponse(observedResponse(), 503));
    await expect(
      createPoolCandidateAdapter({ fetchImpl }).observeCandidate(
        expectedCandidate(),
      ),
    ).rejects.toMatchObject({ code: "schema" });
  });

  it.each([404, 500])(
    "reports HTTP %s with sanitized errors",
    async (status) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("private-debug-value", { status }));
      await expect(
        createPoolCandidateAdapter({ fetchImpl }).listCandidates(),
      ).rejects.toMatchObject({
        code: "http",
        message: "The pool research request could not be completed.",
      });
    },
  );

  it("sanitizes network and malformed-response errors", async () => {
    const failed = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("private-endpoint-token"));
    await expect(
      createPoolCandidateAdapter({ fetchImpl: failed }).listCandidates(),
    ).rejects.toMatchObject({
      code: "network",
      message:
        "Pool research is unavailable. The read service could not be reached.",
    });
    const malformed = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("private-invalid-json", {
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(
      createPoolCandidateAdapter({ fetchImpl: malformed }).listCandidates(),
    ).rejects.toMatchObject({ code: "schema" });
  });

  it("preserves abort semantics", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new DOMException("Cancelled", "AbortError"));
    await expect(
      createPoolCandidateAdapter({ fetchImpl }).listCandidates(
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops reading an oversized streamed body and cancels it", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(262145));
        },
        cancel,
      }),
      { headers: { "Content-Type": "application/json" } },
    );
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(
      createPoolCandidateAdapter({ fetchImpl }).listCandidates(),
    ).rejects.toMatchObject({ code: "schema" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects invalid UTF-8 instead of replacing it inside metadata", async () => {
    const response = new Response(new Uint8Array([0xff]), {
      headers: { "Content-Type": "application/json" },
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(
      createPoolCandidateAdapter({ fetchImpl }).listCandidates(),
    ).rejects.toMatchObject({ code: "schema" });
  });
});
