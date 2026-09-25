import { StoredParticipationReadModel } from './participation-read-model';
import { MockQueryError } from './query-errors';
import type { SnapshotStore } from './snapshot-store';
import type { ScenarioScope } from '../../modules/foundation/context';
import { parseLocalLeaderboard } from '../client/local-leaderboard-wire';

/** Derive only from one validated saved projection. No clock, purchase, sync or persistence writes. */
export function buildLocalLeaderboard(store: SnapshotStore, scope: ScenarioScope) {
  const projection = new StoredParticipationReadModel(store, scope).read();
  if (projection === null) throw new MockQueryError('SOURCE_NOT_READY');
  const totals = new Map<string, bigint>();
  for (const entry of projection.data.entries) totals.set(entry.accountId, (totals.get(entry.accountId) ?? BigInt(0)) + BigInt(entry.ticketCount));
  const sorted = [...totals].filter(([, count]) => count > BigInt(0)).sort(([a, x], [b, y]) => x === y ? (a < b ? -1 : a > b ? 1 : 0) : x > y ? -1 : 1);
  let rank = 0;
  const items = sorted.map(([accountId, count], index) => {
    if (index === 0 || count !== sorted[index - 1][1]) rank = index + 1;
    return { rank, accountId, ticketCount: count.toString() };
  });
  const round = { scope: projection.scope, projectionRevision: projection.revision, checkpoint: projection.checkpoint,
    freshness: projection.freshness, round: projection.data.round };
  return parseLocalLeaderboard({ rule: 'round-effective-tickets-v1', round, items },
    { scope: projection.scope, round: projection.data.round.ref, asset: projection.data.round.asset });
}
