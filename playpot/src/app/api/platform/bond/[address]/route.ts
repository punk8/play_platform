import { NextResponse } from 'next/server';
import { stage5Config } from '@/lib/platform/config';
import { readBondPositions } from '@/lib/platform/stage5';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/** GET /api/platform/bond/<address>: this wallet's bond positions, with what has vested and what can be claimed now. */
export async function GET(_request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  const config = stage5Config();
  if (!config) return NextResponse.json({ error: 'Bonds are not open.' }, { status: 404, headers: noStore });
  try {
    return NextResponse.json(await readBondPositions(config, address), { headers: noStore });
  } catch (error) {
    console.error('bond positions read failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The chain could not be read.' }, { status: 503, headers: noStore });
  }
}
