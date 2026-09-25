import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { clientAmount, copyParticipationJson, sameClientValue } from './participation-client-values';
import { parseParticipationRoundResult } from './participation-view-contract';
import type { LocalSession } from './local-view-wire';

/** Local display contract only. Rank is not a winning probability or a payment instruction. */
export function parseLocalLeaderboard(input: unknown, binding: Pick<LocalSession, 'scope' | 'round' | 'asset'>) {
  const data = record(copyParticipationJson(input), ['rule', 'round', 'items'], 'local leaderboard');
  if (data.rule !== 'round-effective-tickets-v1' || !Array.isArray(data.items)) return invalid('leaderboard rule');
  const round = parseParticipationRoundResult(data.round);
  if (!sameClientValue(round.scope, binding.scope) || !sameClientValue(round.round.ref, binding.round) ||
      !sameClientValue(round.round.asset, binding.asset)) return invalid('leaderboard binding');
  const seen = new Set<string>();
  let total = BigInt(0), previousCount: bigint | undefined, previousAccount = '', rank = 0;
  const items = data.items.map((raw, index) => {
    const item = record(raw, ['rank', 'accountId', 'ticketCount'], 'leaderboard row');
    const accountId = identifier(item.accountId, 'leaderboard account'), ticketCount = clientAmount(item.ticketCount, true);
    const count = BigInt(ticketCount);
    if (seen.has(accountId) || count > BigInt(round.round.limits.perAccountTickets) ||
        (previousCount !== undefined && (count > previousCount || (count === previousCount && accountId <= previousAccount)))) return invalid('leaderboard order');
    // Account identifiers only stabilize display within a tie; they never break the rank tie.
    if (previousCount !== count) rank = index + 1;
    if (revision(item.rank, 'leaderboard rank') !== rank) return invalid('leaderboard rank');
    seen.add(accountId); total += count; previousCount = count; previousAccount = accountId;
    return Object.freeze({ rank, accountId, ticketCount });
  });
  if (total.toString() !== round.round.totalTickets || items.length !== round.round.participantCount) return invalid('leaderboard totals');
  return Object.freeze({ rule: 'round-effective-tickets-v1' as const, round, items: Object.freeze(items) });
}
export type LocalLeaderboard = ReturnType<typeof parseLocalLeaderboard>;
