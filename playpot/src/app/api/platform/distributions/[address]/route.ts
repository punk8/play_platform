import { NextResponse } from 'next/server';
import { loadWalletDistributions } from '@/lib/platform/ledger';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/** GET /api/platform/distributions/<address>: the wallet's leaves with their on-chain status and claim parameters. */
export async function GET(_request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  const distributions = await loadWalletDistributions(address);
  if (distributions === null) return NextResponse.json({ error: 'The ledger is unavailable.' }, { status: 503, headers: noStore });
  return NextResponse.json(distributions, { headers: noStore });
}
