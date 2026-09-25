import { NextResponse } from 'next/server';
import { stage2Config } from '@/lib/platform/config';
import { readHouse } from '@/lib/platform/stage2';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/** GET /api/platform/house/<address>: that wallet's House, its positions and its allocations. */
export async function GET(_request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  const config = stage2Config();
  if (config === null) return NextResponse.json({ error: 'The founding sale is not configured.' }, { status: 404, headers: noStore });
  try {
    return NextResponse.json(await readHouse(config, address), { headers: noStore });
  } catch (error) {
    console.error('house read failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The chain could not be read.' }, { status: 503, headers: noStore });
  }
}
