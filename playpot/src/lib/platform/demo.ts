/**
 * Simulated data for the platform pages, shown the way the launched pages will look (no on-page label).
 *
 * Two independent switches, both off only when NEXT_PUBLIC_PLATFORM_DEMO=off:
 * - the simulated ledger: used by `loadLedger` when no chain is configured (a bundled local rehearsal), so the
 *   stage-1 pages show a complete example instead of "not connected";
 * - the simulated stage-2 and stage-3 blocks (founding sale, Houses, growth rounds, buybacks, unlocks), which
 *   have no contracts yet and are shown from illustrative figures.
 * A configured chain always wins over the simulated ledger. Nothing here is a balance, an offer or a decision.
 */
import fixture from './demo-ledger.json';
import type { Cursor, IndexedEvent, Snapshot, StoredLeaf } from './indexer';
import type { LedgerConfig } from './read-model';


/** Off only when the environment says so; the pages are otherwise complete with simulated content. */
export function simulationEnabled(): boolean {
  return process.env.NEXT_PUBLIC_PLATFORM_DEMO !== 'off';
}

/**
 * The stage-2 and stage-3 previews (a sale in flight, a House, a growth round, buybacks) are opt-in: by default the
 * pages show the launched stage-1 state, where those stages are not open yet. Never on when the simulation is off.
 */
export function stagePreviewEnabled(): boolean {
  return simulationEnabled() && process.env.NEXT_PUBLIC_PLATFORM_STAGE_PREVIEW === 'on';
}

export type DemoLedgerInput = Readonly<{ config: LedgerConfig; cursor: Cursor | null; events: readonly IndexedEvent[]; snapshots: readonly Snapshot[]; leaves: readonly StoredLeaf[] }>;

/** The bundled rehearsal ledger, or null when the simulation is off. */
export function demoLedgerInput(): DemoLedgerInput | null {
  if (!simulationEnabled()) return null;
  const data = fixture as unknown as DemoLedgerInput & { label: string };
  return { config: data.config, cursor: data.cursor, events: data.events, snapshots: data.snapshots, leaves: data.leaves };
}
