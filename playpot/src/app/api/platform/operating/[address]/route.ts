import { NextResponse } from 'next/server';
import { stage3Config } from '@/lib/platform/config';
import { PublishedSetError, resolvePublishedStore } from '@/lib/platform/published';
import { readWalletAllocations } from '@/lib/platform/stage3';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/**
 * GET /api/platform/operating/<address>: this wallet's operating-distribution allocations, joined with what the
 * chain says about each one. Named `operating`, not `distribution`, because `/api/platform/distributions` is
 * already the PoL ledger route and two paths differing by one letter is a trap for whoever reads this next.
 *
 * Default deny: with no allocation set published there is nothing to serve, and a wallet that is not in the
 * published set simply has nothing to claim. Only the amount, the tranche and the proof leave the operator —
 * never another wallet's line, and never anything about why a beneficiary is in the set. The sets come from the
 * database the operator publishes to, or from `PLATFORM_DISTRIBUTION_FILE` for local work (see published.ts).
 */
export async function GET(_request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  }
  const config = stage3Config();
  if (!config) return NextResponse.json({ error: 'Stage 3 is not configured.', published: false }, { status: 404, headers: noStore });
  const store = resolvePublishedStore(config.chainId);
  if (!store) return NextResponse.json({ error: 'No allocation set is published.', published: false }, { status: 404, headers: noStore });
  let mine;
  try {
    if (!(await store.hasPartnerAllocations())) return NextResponse.json({ error: 'No allocation set is published.', published: false }, { status: 404, headers: noStore });
    mine = await store.partnerAllocationsFor(address);
  } catch (error) {
    console.error('distribution set unreadable', error instanceof PublishedSetError ? error.message : error instanceof Error ? error.name : error);
    return NextResponse.json({ error: 'The allocation set could not be read.' }, { status: 503, headers: noStore });
  }
  try {
    const allocations = await readWalletAllocations(config, mine);
    return NextResponse.json({ published: true, allocations }, { headers: noStore });
  } catch (error) {
    console.error('distribution read failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The chain could not be read.' }, { status: 503, headers: noStore });
  }
}
