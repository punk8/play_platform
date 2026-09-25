import { NextResponse } from 'next/server';
import { loadLedger } from '@/lib/platform/ledger';
import { publicLedger } from '@/lib/platform/read-model';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/** GET /api/platform/ledger: the public ledger (V0.4 p37, stage 1 subset) without the raw rows behind it. */
export async function GET() {
  const ledger = await loadLedger();
  return NextResponse.json(publicLedger(ledger), { status: ledger.error ? 503 : 200, headers: noStore });
}
