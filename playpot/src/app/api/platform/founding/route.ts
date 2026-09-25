import { NextResponse } from 'next/server';
import { stage2Config } from '@/lib/platform/config';
import { readSale } from '@/lib/platform/stage2';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/** GET /api/platform/founding: the sale and the seat ledger, read at one block. */
export async function GET() {
  const config = stage2Config();
  if (config === null) return NextResponse.json({ error: 'The founding sale is not configured.' }, { status: 404, headers: noStore });
  try {
    return NextResponse.json(await readSale(config), { headers: noStore });
  } catch (error) {
    console.error('founding read failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'The chain could not be read.' }, { status: 503, headers: noStore });
  }
}
