import { NextResponse } from 'next/server';
import { integerEnv } from '@/lib/platform/config';
import { PublishedSetError, resolvePublishedStore } from '@/lib/platform/published';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/**
 * GET /api/platform/eligibility/<address>[?root=0x…]: the wallet's attestation from the published set, or 404.
 *
 * Default deny: with no set published there is nothing to serve, which is the honest state until the legal
 * answers arrive. The set is built by `play402_FE/src/adapters/eligibility-service` and published by the operator
 * (the database, or `PLATFORM_ELIGIBILITY_FILE` for local work); the decisions behind it never leave the operator,
 * and nothing but the cap, the leaf and the proof is served. `root` selects the set the sale froze; without it the
 * most recently published set answers.
 */
export async function GET(request: Request, context: { params: Promise<{ address: string }> }) {
  const { address } = await context.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: 'A wallet address is required.' }, { status: 400, headers: noStore });
  const root = new URL(request.url).searchParams.get('root') ?? undefined;
  if (root !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(root)) return NextResponse.json({ error: 'The root must be a 32-byte hex value.' }, { status: 400, headers: noStore });
  const store = resolvePublishedStore(integerEnv('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0));
  if (!store) return NextResponse.json({ error: 'No eligibility list is published.', published: false }, { status: 404, headers: noStore });
  try {
    if (!(await store.hasEligibility())) return NextResponse.json({ error: 'No eligibility list is published.', published: false }, { status: 404, headers: noStore });
    const found = await store.eligibilityFor(address, root);
    if (!found) return NextResponse.json({ error: 'This wallet is not in the published list.', published: true, ...(root ? { root: root.toLowerCase() } : {}) }, { status: 404, headers: noStore });
    return NextResponse.json({ published: true, root: found.root, maxSeats: found.maxSeats, proof: found.proof }, { headers: noStore });
  } catch (error) {
    console.error('eligibility set unreadable', error instanceof PublishedSetError ? error.message : error instanceof Error ? error.name : error);
    return NextResponse.json({ error: 'The eligibility list could not be read.' }, { status: 503, headers: noStore });
  }
}
