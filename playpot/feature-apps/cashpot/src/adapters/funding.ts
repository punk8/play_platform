import type { FundingRoute, FundingRouteCatalog } from "../domain";

/** No demo asset, symbol, deployment flag, or wallet connection admits a funding route. */
export const UNAVAILABLE_FUNDING_ROUTES: readonly FundingRoute[] =
  Object.freeze([]);

/**
 * Preview catalog: deliberately empty for every vault, including unknown IDs.
 * A future reader needs a validated schema and per-route admission evidence;
 * do not infer inputs from a vault's held-asset pair or from a global USDG list.
 */
export function getFundingRoutes(vaultId: string): FundingRouteCatalog {
  return Object.freeze({
    vaultId,
    status: "unavailable",
    routes: UNAVAILABLE_FUNDING_ROUTES,
    reason: "No verified funding routes are configured.",
  });
}
