/**
 * Seat share (V0.4 p. 8): allocation_h = floor(Q * W_h / sum W), with the whole-cap scenario shown beside the
 * current one so nobody advertises a permanent share from an early, small denominator.
 */
import {
  SIMULATOR_VERSION, atoms, count, exact, freezeDeep, gridSize, invalid, list, mulDiv, ratioBps, requireDesignVersion,
} from './shared';

const ALLOCATION_FIELDS = ['designVersion', 'budgetValueAtoms', 'activeSeats', 'seatCap', 'seatCounts'] as const;
const GRID_FIELDS = ['designVersion', 'seatCap', 'activeSeatsList', 'availableSurplusAtomsList', 'alphaBpsList', 'seatCounts'] as const;
const MAX_SEATS = 1_000_000_000;

export type SeatAllocationRow = Readonly<{
  seats: number;
  allocationAtoms: string;
  shareBps: string | null;
  allocationAtCapAtoms: string;
  shareAtCapBps: string | null;
}>;

export type SeatAllocation = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-seat-allocation';
  budgetValueAtoms: string;
  activeSeats: number;
  seatCap: number;
  weightZero: boolean;
  perSeatAtoms: string | null;
  dustAtoms: string | null;
  rows: readonly SeatAllocationRow[];
}>;

export type SeatShareGrid = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-seat-share-grid';
  rows: readonly Readonly<{
    availableSurplusAtoms: string;
    alphaBps: number;
    activeSeats: number;
    partnerBudgetAtoms: string;
    allocation: SeatAllocation;
  }>[];
}>;

export function seatAllocation(input: unknown): SeatAllocation {
  const data = exact(input, ALLOCATION_FIELDS, 'seat allocation input');
  requireDesignVersion(data.designVersion);
  const budget = atoms(data.budgetValueAtoms, 'budgetValueAtoms');
  const seatCap = count(data.seatCap, 'seatCap', MAX_SEATS);
  const activeSeats = count(data.activeSeats, 'activeSeats', seatCap);
  if (seatCap === 0) return invalid('seatCap');
  const seatCounts = list(data.seatCounts, 'seatCounts', item => count(item, 'seatCounts', activeSeats));
  const active = BigInt(activeSeats);
  const cap = BigInt(seatCap);
  const weightZero = activeSeats === 0;
  const perSeat = weightZero ? null : budget / active;
  const dust = perSeat === null ? null : budget - perSeat * active;
  const rows = seatCounts.map(seats => {
    const held = BigInt(seats);
    return {
      seats,
      allocationAtoms: (weightZero ? BigInt(0) : mulDiv(budget, held, active)).toString(),
      shareBps: ratioBps(held, active),
      allocationAtCapAtoms: mulDiv(budget, held, cap).toString(),
      shareAtCapBps: ratioBps(held, cap),
    };
  });
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-seat-allocation' as const,
    budgetValueAtoms: budget.toString(),
    activeSeats,
    seatCap,
    weightZero,
    perSeatAtoms: perSeat === null ? null : perSeat.toString(),
    dustAtoms: dust === null ? null : dust.toString(),
    rows,
  });
}

export function seatShareGrid(input: unknown): SeatShareGrid {
  const data = exact(input, GRID_FIELDS, 'seat share grid input');
  requireDesignVersion(data.designVersion);
  const seatCap = count(data.seatCap, 'seatCap', MAX_SEATS);
  const activeList = list(data.activeSeatsList, 'activeSeatsList', item => count(item, 'activeSeatsList', seatCap));
  const surplusList = list(data.availableSurplusAtomsList, 'availableSurplusAtomsList', item => atoms(item, 'availableSurplusAtomsList'));
  const alphaList = list(data.alphaBpsList, 'alphaBpsList', item => count(item, 'alphaBpsList', 10000));
  const seatCounts = list(data.seatCounts, 'seatCounts', item => count(item, 'seatCounts', seatCap));
  gridSize(surplusList, alphaList, activeList);
  const rows = [];
  for (const surplus of surplusList) {
    for (const alpha of alphaList) {
      const partnerBudget = mulDiv(surplus, BigInt(alpha), BigInt(10000));
      for (const activeSeats of activeList) {
        const allocation = seatAllocation({
          designVersion: data.designVersion,
          budgetValueAtoms: partnerBudget.toString(),
          activeSeats,
          seatCap,
          seatCounts: seatCounts.filter(seats => seats <= activeSeats),
        });
        rows.push({
          availableSurplusAtoms: surplus.toString(),
          alphaBps: alpha,
          activeSeats,
          partnerBudgetAtoms: partnerBudget.toString(),
          allocation,
        });
      }
    }
  }
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-seat-share-grid' as const,
    rows,
  });
}
