/**
 * Unlock sell-pressure curve (V0.4 pp. 10, 22): when seat principal, team vesting and other unlocks could hit
 * the protocol-owned POT/ETH pool, epoch by epoch, against a constant-product pool with no fee and no new
 * buyers. Worst case by construction: every cohort requests its exit at maturity.
 */
import {
  SIMULATOR_VERSION, atoms, bps, count, exact, floorDiv, freezeDeep, invalid, label, list, mulDiv, ratioBps,
  requireDesignVersion,
} from './shared';

const FIELDS = [
  'designVersion', 'epochDays', 'minLockDays', 'exitCooldownDays', 'seatPotAtoms', 'horizonEpochs', 'cohorts', 'teamVesting',
  'otherUnlocks', 'lpPotAtoms', 'lpEthWei', 'ethUnit', 'ethUsdScaledList', 'priceScale',
] as const;
const COHORT_FIELDS = ['label', 'activationEpoch', 'seats', 'exitRatioBps'] as const;
const VESTING_FIELDS = ['totalAtoms', 'cliffEpochs', 'vestingEpochs'] as const;
const OTHER_FIELDS = ['label', 'epoch', 'atoms'] as const;
const MAX_EPOCHS = 600;
const MAX_SEATS = 1_000_000_000;

export type UnlockEpochRow = Readonly<{
  epoch: number;
  seatsWithdrawable: number;
  seatPrincipalAtoms: string;
  seatSellableAtoms: string;
  teamVestedAtoms: string;
  otherAtoms: string;
  newSellableAtoms: string;
  cumulativeSellableAtoms: string;
  newVsLpPotBps: string | null;
  cumulativeVsLpPotBps: string | null;
  dumpEthOutWei: string | null;
  dumpPriceAfterBps: string | null;
  dumpUsdScaledList: readonly (string | null)[];
}>;

export type UnlockPressureCurve = Readonly<{
  schemaVersion: 1;
  simulatorVersion: typeof SIMULATOR_VERSION;
  executionKind: 'simulated-unlock-pressure';
  epochDays: number;
  minLockDays: number;
  exitCooldownDays: number;
  horizonEpochs: number;
  lpPotAtoms: string;
  lpEthWei: string;
  rows: readonly UnlockEpochRow[];
  totalSellableAtoms: string;
  beyondHorizonAtoms: string;
}>;

export function unlockPressureCurve(input: unknown): UnlockPressureCurve {
  const data = exact(input, FIELDS, 'unlock pressure input');
  requireDesignVersion(data.designVersion);
  const epochDays = count(data.epochDays, 'epochDays', 3650);
  if (epochDays === 0) return invalid('epochDays');
  const minLockDays = count(data.minLockDays, 'minLockDays', 36_500);
  const exitCooldownDays = count(data.exitCooldownDays, 'exitCooldownDays', 36_500);
  const seatPot = atoms(data.seatPotAtoms, 'seatPotAtoms');
  const horizon = count(data.horizonEpochs, 'horizonEpochs', MAX_EPOCHS);
  if (horizon === 0) return invalid('horizonEpochs');
  const cohorts = list(data.cohorts, 'cohorts', item => {
    const c = exact(item, COHORT_FIELDS, 'cohort');
    return {
      label: label(c.label, 'cohort label'),
      activationEpoch: count(c.activationEpoch, 'activationEpoch', MAX_EPOCHS),
      seats: count(c.seats, 'seats', MAX_SEATS),
      exitRatioBps: bps(c.exitRatioBps, 'exitRatioBps'),
    };
  });
  const vesting = exact(data.teamVesting, VESTING_FIELDS, 'teamVesting');
  const teamTotal = atoms(vesting.totalAtoms, 'totalAtoms');
  const cliff = count(vesting.cliffEpochs, 'cliffEpochs', MAX_EPOCHS);
  const vestingEpochs = count(vesting.vestingEpochs, 'vestingEpochs', MAX_EPOCHS);
  if (vestingEpochs === 0) return invalid('vestingEpochs');
  const others = list(data.otherUnlocks, 'otherUnlocks', item => {
    const o = exact(item, OTHER_FIELDS, 'other unlock');
    return { label: label(o.label, 'unlock label'), epoch: count(o.epoch, 'epoch', MAX_EPOCHS), atoms: atoms(o.atoms, 'atoms') };
  }, 0);
  const lpPot = atoms(data.lpPotAtoms, 'lpPotAtoms');
  const lpEth = atoms(data.lpEthWei, 'lpEthWei');
  const ethUnit = atoms(data.ethUnit, 'ethUnit');
  if (ethUnit === BigInt(0)) return invalid('ethUnit');
  const ethUsdList = list(data.ethUsdScaledList, 'ethUsdScaledList', item => atoms(item, 'ethUsdScaledList'));
  atoms(data.priceScale, 'priceScale');

  const perEpochVesting = teamTotal / BigInt(vestingEpochs);
  const lastVestingEpoch = cliff + vestingEpochs;
  const rows: UnlockEpochRow[] = [];
  let cumulative = BigInt(0);
  let total = BigInt(0);
  let beyond = BigInt(0);
  const withdrawableEpoch = (activationEpoch: number) =>
    floorDiv(activationEpoch * epochDays + minLockDays + exitCooldownDays, epochDays);

  for (const cohort of cohorts) {
    if (withdrawableEpoch(cohort.activationEpoch) > horizon) {
      beyond += mulDiv(seatPot * BigInt(cohort.seats), cohort.exitRatioBps, BigInt(10000));
    }
  }
  for (const other of others) if (other.epoch > horizon) beyond += other.atoms;
  if (lastVestingEpoch > horizon) {
    for (let e = horizon + 1; e <= lastVestingEpoch; e++) beyond += teamVestedAt(e);
  }

  function teamVestedAt(epoch: number): bigint {
    if (epoch <= cliff || epoch > lastVestingEpoch) return BigInt(0);
    if (epoch === lastVestingEpoch) return teamTotal - perEpochVesting * BigInt(vestingEpochs - 1);
    return perEpochVesting;
  }

  for (let epoch = 1; epoch <= horizon; epoch++) {
    let seats = 0;
    let sellable = BigInt(0);
    for (const cohort of cohorts) {
      if (withdrawableEpoch(cohort.activationEpoch) !== epoch) continue;
      seats += cohort.seats;
      sellable += mulDiv(seatPot * BigInt(cohort.seats), cohort.exitRatioBps, BigInt(10000));
    }
    let other = BigInt(0);
    for (const unlock of others) if (unlock.epoch === epoch) other += unlock.atoms;
    const team = teamVestedAt(epoch);
    const fresh = sellable + team + other;
    cumulative += fresh;
    total += fresh;
    const poolKnown = lpPot > BigInt(0);
    const ethOut = poolKnown ? mulDiv(lpEth, fresh, lpPot + fresh) : null;
    const priceAfter = poolKnown ? (lpPot * lpPot * BigInt(10000)) / ((lpPot + fresh) * (lpPot + fresh)) : null;
    rows.push({
      epoch,
      seatsWithdrawable: seats,
      seatPrincipalAtoms: (seatPot * BigInt(seats)).toString(),
      seatSellableAtoms: sellable.toString(),
      teamVestedAtoms: team.toString(),
      otherAtoms: other.toString(),
      newSellableAtoms: fresh.toString(),
      cumulativeSellableAtoms: cumulative.toString(),
      newVsLpPotBps: ratioBps(fresh, lpPot),
      cumulativeVsLpPotBps: ratioBps(cumulative, lpPot),
      dumpEthOutWei: ethOut === null ? null : ethOut.toString(),
      dumpPriceAfterBps: priceAfter === null ? null : priceAfter.toString(),
      dumpUsdScaledList: ethUsdList.map(price => (ethOut === null ? null : mulDiv(ethOut, price, ethUnit).toString())),
    });
  }

  return freezeDeep({
    schemaVersion: 1 as const,
    simulatorVersion: SIMULATOR_VERSION,
    executionKind: 'simulated-unlock-pressure' as const,
    epochDays,
    minLockDays,
    exitCooldownDays,
    horizonEpochs: horizon,
    lpPotAtoms: lpPot.toString(),
    lpEthWei: lpEth.toString(),
    rows,
    totalSellableAtoms: total.toString(),
    beyondHorizonAtoms: beyond.toString(),
  });
}
