import { NextResponse } from 'next/server';
import { stage3Config } from '@/lib/platform/config';
import { readRound } from '@/lib/platform/stage3';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/**
 * GET /api/platform/growth/<address>: the newest growth round read for one wallet — its House, the weight that
 * House may cast, what it has already cast, and which projects it is a related party to.
 *
 * Everything here is on the chain already; this route exists so the page reads it at one block through the same
 * code the server uses, rather than assembling it in the browser from several reads at different heights.
 */
export async function GET(_request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  }
  const config = stage3Config();
  if (!config) return NextResponse.json({ error: 'Stage 3 is not configured.' }, { status: 404, headers: noStore });
  try {
    const round = await readRound(config, address.toLowerCase());
    if (!round) return NextResponse.json({ error: 'No growth round has been opened yet.', round: null }, { status: 404, headers: noStore });
    return NextResponse.json(round, { headers: noStore });
  } catch (error) {
    console.error('growth round read failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The chain could not be read.' }, { status: 503, headers: noStore });
  }
}
