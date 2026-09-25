import { NextResponse } from 'next/server';
import { platformConfig } from '@/lib/platform/config';
import { resolveStore } from '@/lib/platform/ledger';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store' };

/** Public, confirmed Rollpot round events from the platform's existing ledger indexer. */
export async function GET() {
  const config = platformConfig();
  if (!config?.addresses.rounds) return NextResponse.json({ error: 'Rollpot events are not configured' }, { status: 503, headers });
  const store = resolveStore(config.chainId);
  if (!store) return NextResponse.json({ error: 'Rollpot events are not configured' }, { status: 503, headers });
  try {
    const [cursor, events] = await Promise.all([store.readCursor(), store.listEvents()]);
    return NextResponse.json({
      chainId: config.chainId,
      rounds: config.addresses.rounds,
      indexedBlock: cursor?.blockNumber ?? null,
      events: events.filter(event => event.contract === 'rounds'),
    }, { headers });
  } catch {
    return NextResponse.json({ error: 'Rollpot events are unavailable' }, { status: 503, headers });
  }
}
