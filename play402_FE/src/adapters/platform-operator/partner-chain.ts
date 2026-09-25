/**
 * The partner distribution publisher's chain side (K3-1): settle the epoch's seat power, build the root from the
 * Houses' power and the reserve's balances, propose and fund it with the publisher key, publish the claims the site
 * serves, and write the Safe file that confirms the root once the review period ends.
 *
 * One act per step, with a record per epoch, so a crash between any two of them resumes where it stopped rather than
 * building, proposing or funding twice.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodeFunctionData, parseAbi, stringToHex, type Account, type Address, type Hex } from 'viem';
import { buildDistribution } from '../distribution-engine/index';
import { read, send, type Clients } from './chain';
import {
  buildPartnerInput, decidePartnerStep, partnerSnapshotHash, publishedAllocations,
  type HouseRead, type PartnerJobConfig, type PartnerRecord,
} from './partner';

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const ROOT_STATUS = [null, 'proposed', 'funded', 'confirmed', 'voided'] as const;
/** Positions poked per transaction when an epoch's seat power has to be settled. */
const POKE_BATCH = 200;

function bigintJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

export type PartnerStepConfig = PartnerJobConfig & Readonly<{ stateDir: string; databaseUrl?: string }>;

export async function partnerStep(c: Clients, keys: Readonly<{ publisher: Account; anyone: Account }>, config: PartnerStepConfig): Promise<Readonly<{ line: string; tx?: Hex }>> {
  const currentEpoch = Number(await read<bigint>(c, 'epochs', 'EpochManager', 'currentEpoch'));
  const target = currentEpoch - 1;
  const dir = path.join(config.stateDir, 'partner');
  const recordFile = path.join(dir, `epoch-${String(Math.max(target, 0)).padStart(5, '0')}.json`);
  const record = existsSync(recordFile) ? (JSON.parse(readFileSync(recordFile, 'utf8')) as PartnerRecord) : null;
  const save = (next: PartnerRecord) => { mkdirSync(dir, { recursive: true }); writeFileSync(recordFile, `${bigintJson(next)}\n`); };
  const now = Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp);
  const epochEnd = target >= 1 ? Number(await read<bigint>(c, 'epochs', 'EpochManager', 'epochEnd', [BigInt(target)])) : 0;
  const rootOfEpoch = target >= 1 ? Number(await read<bigint>(c, 'partnerManager', 'PartnerDistributionManager', 'rootOfEpoch', [BigInt(target)])) : 0;
  const rootStatus = rootOfEpoch ? ROOT_STATUS[(await read<{ status: number }>(c, 'partnerManager', 'PartnerDistributionManager', 'rootOf', [BigInt(rootOfEpoch)])).status] : null;
  const positions = Number(await read<bigint>(c, 'seats', 'SeatController', 'positionCount'));
  const settled = target >= 1 && rootOfEpoch === 0 ? await read<boolean>(c, 'seatPower', 'SeatPowerController', 'isEpochSettled', [BigInt(target), BigInt(positions)]) : true;
  const action = decidePartnerStep({ currentEpoch, epochEnd, now, graceSeconds: config.graceSeconds, rootOfEpoch, rootStatus, record, settled });

  switch (action.kind) {
    case 'none':
    case 'wait':
      return { line: action.reason };
    case 'settle': {
      // Accrual is permissionless and can only add time that has passed; any key may pay for it.
      const ids = Array.from({ length: positions }, (_, i) => BigInt(i + 1));
      let tx: Hex | undefined;
      for (let i = 0; i < ids.length; i += POKE_BATCH) tx = await send(c, keys.anyone, c.at('seatPower'), 'SeatPowerController', 'pokeMany', [ids.slice(i, i + POKE_BATCH)]);
      return { line: `epoch ${target}: seat power settled for ${positions} position(s)`, ...(tx ? { tx } : {}) };
    }
    case 'build': {
      if (await read<boolean>(c, 'seatPower', 'SeatPowerController', 'epochVersionMixed', [BigInt(target)])) {
        return { line: `epoch ${target} accrued under two eligibility versions; a distribution has to bind to one, and that is a decision, not a default` };
      }
      const houseCount = Number(await read<bigint>(c, 'houses', 'HouseRegistry', 'houseCount'));
      const houses: HouseRead[] = [];
      for (let id = 1; id <= houseCount; id++) {
        const house = await read<{ owner: Address }>(c, 'houses', 'HouseRegistry', 'houseOf', [BigInt(id)]);
        houses.push({ houseId: id, owner: house.owner, power: await read<bigint>(c, 'seatPower', 'SeatPowerController', 'houseEpochPower', [BigInt(id), BigInt(target)]) });
      }
      const budgets = [];
      for (const asset of config.assets) {
        budgets.push({ asset, amount: await c.pub.readContract({ address: asset as Address, abi: ERC20, functionName: 'balanceOf', args: [c.at('partnerReserve')] }) });
      }
      if (houses.every(h => h.power === BigInt(0))) return { line: `epoch ${target}: no House earned seat power; there is nothing to weight a distribution by` };
      if (budgets.every(b => b.amount === BigInt(0))) return { line: `epoch ${target}: the partner reserve holds nothing to distribute` };
      const delays = (await read<readonly bigint[]>(c, 'partnerManager', 'PartnerDistributionManager', 'scheduleOf', [BigInt(config.scheduleId)])).map(Number);
      const rootId = Number(await read<bigint>(c, 'partnerManager', 'PartnerDistributionManager', 'rootCount')) + 1;
      const set = buildDistribution(buildPartnerInput({
        chainId: c.chain.id, distributor: c.at('partnerDistributor'), rootId, epochId: target, calculationVersion: config.calculationVersion,
        budgets, houses, scheduleDelays: delays, tranchesBps: config.tranchesBps,
      }));
      const weighted = houses.filter(h => h.power > BigInt(0)).length;
      if (set.leafCount === 0) {
        // Recorded, so the epoch is settled once: what the reserve holds is budgeted again by the next epoch.
        save({ epochId: target, rootId, stage: 'empty', snapshotHash: partnerSnapshotHash(target, houses, budgets), set });
        return { line: `epoch ${target}: every share of the reserve's balance (${budgets.map(b => `${b.amount} of ${b.asset}`).join(', ')}) rounds to zero over ${weighted} House(s); nothing to distribute` };
      }
      save({ epochId: target, rootId, stage: 'built', snapshotHash: partnerSnapshotHash(target, houses, budgets), set });
      return { line: `epoch ${target}: root #${rootId} built, ${set.leafCount} leaves over ${weighted} House(s)` };
    }
    case 'propose': {
      const r = record!;
      const tx = await send(c, keys.publisher, c.at('partnerManager'), 'PartnerDistributionManager', 'propose', [{
        expectedRootId: BigInt(r.rootId), epochId: BigInt(r.epochId), merkleRoot: r.set.root as Hex, snapshotHash: r.snapshotHash,
        calculationVersion: stringToHex(config.calculationVersion, { size: 32 }), rightsVersion: stringToHex(config.rightsVersion, { size: 32 }),
        eligibilityVersion: stringToHex(`seat-eligibility-v${await read<number>(c, 'seatPower', 'SeatPowerController', 'epochEligibilityVersion', [BigInt(r.epochId)])}`, { size: 32 }),
        leafCount: BigInt(r.set.leafCount), scheduleId: BigInt(config.scheduleId),
        assets: r.set.lines.map(l => l.asset as Address), declaredTotals: r.set.lines.map(l => BigInt(l.declaredTotal)),
        leafTotals: r.set.lines.map(l => BigInt(l.leafTotal)), remainders: r.set.lines.map(l => BigInt(l.remainder)),
      }]);
      save({ ...r, stage: 'proposed' });
      return { line: `epoch ${r.epochId}: root #${r.rootId} proposed`, tx };
    }
    case 'fund': {
      const r = record!;
      const tx = await send(c, keys.publisher, c.at('partnerManager'), 'PartnerDistributionManager', 'fund', [BigInt(r.rootId)]);
      save({ ...r, stage: 'funded' });
      return { line: `root #${r.rootId} funded from the reserve; the review period has started`, tx };
    }
    case 'publish': {
      const r = record!;
      const rows = publishedAllocations(r.rootId, r.set);
      if (config.publish.kind === 'file') publishToFile(config.publish.path, rows);
      else await publishToPostgres(config.databaseUrl!, c.chain.id, rows);
      const root = await read<{ reviewDeadline: bigint }>(c, 'partnerManager', 'PartnerDistributionManager', 'rootOf', [BigInt(r.rootId)]);
      const deadline = Number(root.reviewDeadline);
      const confirmFile = path.join(dir, `epoch-${String(r.epochId).padStart(5, '0')}-confirm.safe.json`);
      const manager = c.at('partnerManager');
      writeFileSync(confirmFile, `${bigintJson({
        version: '1.0', chainId: String(c.chain.id), createdAt: 0,
        meta: {
          name: `Confirm the partner distribution of epoch ${r.epochId}`,
          description: `The Safe confirms partner root #${r.rootId} after the review period ends at ${new Date(deadline * 1000).toISOString()} (unix ${deadline}). Its assets are already in the distributor; check the published claims first.`,
          txBuilderVersion: '1.16.5', createdFromSafeAddress: c.at('safe'), createdFromOwnerAddress: '', checksum: '',
        },
        transactions: [{ to: manager, value: '0', data: encodeFunctionData({ abi: c.abi('PartnerDistributionManager'), functionName: 'confirm', args: [BigInt(r.rootId)] }), contractMethod: null, contractInputsValues: null }],
      })}\n`);
      save({ ...r, stage: 'published', confirmFile });
      return { line: `root #${r.rootId}: ${rows.length} claims published; the Safe confirms it from ${path.basename(confirmFile)}` };
    }
  }
}

/** The site's partner claim file (`PLATFORM_PARTNER_ALLOCATIONS_FILE`), merged by root, tranche and allocation. */
export function publishToFile(file: string, rows: readonly Readonly<Record<string, unknown>>[]): void {
  let existing: Record<string, unknown>[] = [];
  try { existing = (JSON.parse(readFileSync(file, 'utf8')) as { allocations: Record<string, unknown>[] }).allocations ?? []; } catch { existing = []; }
  const key = (row: Readonly<Record<string, unknown>>) => `${row.rootId}/${row.trancheId}/${row.allocationId}`;
  const merged = new Map(existing.map(row => [key(row), row]));
  for (const row of rows) merged.set(key(row), row);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${bigintJson({ allocations: [...merged.values()] })}\n`);
}

export async function publishToPostgres(databaseUrl: string, chainId: number, rows: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (const row of rows) {
      await pool.query(
        `insert into public.partner_allocations (chain_id, root_id, tranche_id, allocation_id, beneficiary, house_id, asset, amount, proof)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (chain_id, root_id, tranche_id, allocation_id) do update set beneficiary = excluded.beneficiary, house_id = excluded.house_id,
           asset = excluded.asset, amount = excluded.amount, proof = excluded.proof`,
        [chainId, row.rootId, row.trancheId, row.allocationId, String(row.beneficiary).toLowerCase(), row.houseId, String(row.asset).toLowerCase(), row.amount, JSON.stringify(row.proof)],
      );
    }
  } finally {
    await pool.end();
  }
}
