/**
 * Genesis inventory coverage (V0.4 p. 19):
 *   N_genesis * K + initialPOL_POT + rewardInventory + teamAndOtherAllocations <= genesisSupply
 * plus the derived bond room, the 2% monthly reward cap at TGE and how many epochs the PoL budget lasts at
 * that cap.
 */
import {
  SIMULATOR_VERSION, atoms, count, exact, freezeDeep, gridSize, invalid, list, mulDiv, requireDesignVersion,
} from './shared';

const RESERVE_FIELDS = ['polAtoms', 'stakeAtoms', 'launchAtoms'] as const;
const FIELDS = [
  'designVersion', 'genesisSupplyAtoms', 'maxSupplyEffectiveAtoms', 'seatPotAtoms', 'genesisSeats', 'initialLpPotAtoms',
  'rewardReserve', 'teamAllocationAtoms', 'protocolInventoryAtoms', 'monthlyCapBps',
] as const;
const GRID_FIELDS = [
  'designVersion', 'genesisSupplyAtoms', 'maxSupplyEffectiveAtoms', 'seatPotAtomsList', 'genesisSeatsList', 'initialLpPotAtoms',
  'rewardReserve', 'teamAllocationAtoms', 'protocolInventoryAtoms', 'monthlyCapBps',
] as const;
const MAX_SEATS = 1_000_000_000;

export type GenesisCoverage = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-genesis-coverage';
  seatPotAtoms: string;
  genesisSeats: number;
  salePrincipalAtoms: string;
  initialLpPotAtoms: string;
  rewardReserveAtoms: string;
  rewardReserve: Readonly<{ polAtoms: string; stakeAtoms: string; launchAtoms: string }>;
  teamAllocationAtoms: string;
  protocolInventoryAtoms: string;
  committedAtoms: string;
  genesisSupplyAtoms: string;
  covered: boolean;
  slackAtoms: string;
  shortfallAtoms: string;
  bondRoomAtoms: string;
  monthlyRewardCapAtoms: string;
  polBudgetEpochsAtCap: string | null;
}>;

export type GenesisCoverageGrid = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-genesis-coverage-grid';
  rows: readonly GenesisCoverage[];
}>;

type Common = Readonly<{
  genesisSupply: bigint;
  maxSupply: bigint;
  lp: bigint;
  pol: bigint;
  stake: bigint;
  launch: bigint;
  team: bigint;
  inventory: bigint;
  capBps: bigint;
}>;

function common(data: Record<string, unknown>): Common {
  const genesisSupply = atoms(data.genesisSupplyAtoms, 'genesisSupplyAtoms');
  const maxSupply = atoms(data.maxSupplyEffectiveAtoms, 'maxSupplyEffectiveAtoms');
  if (maxSupply < genesisSupply) return invalid('maxSupplyEffectiveAtoms');
  const reserve = exact(data.rewardReserve, RESERVE_FIELDS, 'rewardReserve');
  return {
    genesisSupply,
    maxSupply,
    lp: atoms(data.initialLpPotAtoms, 'initialLpPotAtoms'),
    pol: atoms(reserve.polAtoms, 'polAtoms'),
    stake: atoms(reserve.stakeAtoms, 'stakeAtoms'),
    launch: atoms(reserve.launchAtoms, 'launchAtoms'),
    team: atoms(data.teamAllocationAtoms, 'teamAllocationAtoms'),
    inventory: atoms(data.protocolInventoryAtoms, 'protocolInventoryAtoms'),
    capBps: BigInt(count(data.monthlyCapBps, 'monthlyCapBps', 10000)),
  };
}

function coverage(c: Common, seatPot: bigint, genesisSeats: number): GenesisCoverage {
  const principal = seatPot * BigInt(genesisSeats);
  const reserve = c.pol + c.stake + c.launch;
  const committed = principal + c.lp + reserve + c.team + c.inventory;
  const covered = committed <= c.genesisSupply;
  const monthlyCap = mulDiv(c.genesisSupply, c.capBps, BigInt(10000));
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-genesis-coverage' as const,
    seatPotAtoms: seatPot.toString(),
    genesisSeats,
    salePrincipalAtoms: principal.toString(),
    initialLpPotAtoms: c.lp.toString(),
    rewardReserveAtoms: reserve.toString(),
    rewardReserve: { polAtoms: c.pol.toString(), stakeAtoms: c.stake.toString(), launchAtoms: c.launch.toString() },
    teamAllocationAtoms: c.team.toString(),
    protocolInventoryAtoms: c.inventory.toString(),
    committedAtoms: committed.toString(),
    genesisSupplyAtoms: c.genesisSupply.toString(),
    covered,
    slackAtoms: (covered ? c.genesisSupply - committed : BigInt(0)).toString(),
    shortfallAtoms: (covered ? BigInt(0) : committed - c.genesisSupply).toString(),
    bondRoomAtoms: (c.maxSupply - c.genesisSupply).toString(),
    monthlyRewardCapAtoms: monthlyCap.toString(),
    polBudgetEpochsAtCap: monthlyCap === BigInt(0) ? null : (c.pol / monthlyCap).toString(),
  });
}

export function genesisCoverage(input: unknown): GenesisCoverage {
  const data = exact(input, FIELDS, 'genesis coverage input');
  requireDesignVersion(data.designVersion);
  const c = common(data);
  return coverage(c, atoms(data.seatPotAtoms, 'seatPotAtoms'), count(data.genesisSeats, 'genesisSeats', MAX_SEATS));
}

/** K on the outer axis, N_genesis on the inner one. */
export function genesisCoverageGrid(input: unknown): GenesisCoverageGrid {
  const data = exact(input, GRID_FIELDS, 'genesis coverage grid input');
  requireDesignVersion(data.designVersion);
  const c = common(data);
  const seatPots = list(data.seatPotAtomsList, 'seatPotAtomsList', item => atoms(item, 'seatPotAtomsList'));
  const seatCounts = list(data.genesisSeatsList, 'genesisSeatsList', item => count(item, 'genesisSeatsList', MAX_SEATS));
  gridSize(seatPots, seatCounts);
  const rows: GenesisCoverage[] = [];
  for (const seatPot of seatPots) for (const seats of seatCounts) rows.push(coverage(c, seatPot, seats));
  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-genesis-coverage-grid' as const,
    rows,
  });
}
