import { NextResponse } from 'next/server';
import { hasDatabase } from '@/lib/db';
import { platformConfig } from '@/lib/platform/config';
import { indexStep } from '@/lib/platform/indexer';
import { createPgStore } from '@/lib/platform/pg-store';
import { createRpcSource } from '@/lib/platform/rpc-source';
import { handleIndexTick } from '@/lib/platform/tick';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/**
 * One bounded indexing step, for the platform's job runner. The caller proves itself with
 * `Authorization: Bearer <PLATFORM_INDEXER_SECRET>` or, for a Vercel scheduled job, `Bearer <CRON_SECRET>` (Vercel
 * sends that header itself when the project has a `CRON_SECRET`); unauthorized callers get 401 and nothing else.
 * A step that could not run — no configuration, no database, the RPC or the store failing — answers 503, so the
 * scheduler's log shows a failing job rather than a string of successful ticks that indexed nothing.
 *
 * **GET and POST both, on purpose.** A scheduled job on Vercel invokes the path with a **GET**, so a
 * POST-only route would have been declared in `vercel.json`, deployed, and then never called — the pages
 * would simply have stayed at whatever block the last manual run reached, with nothing reporting a fault.
 * POST stays for a person running it by hand.
 */
async function step(request: Request) {
  const secrets = [process.env.PLATFORM_INDEXER_SECRET, process.env.CRON_SECRET].filter((value): value is string => Boolean(value));
  if (secrets.length === 0) return NextResponse.json({ ok: false, status: 'unauthorized' }, { status: 401, headers: noStore });
  const outcome = await handleIndexTick({ authorization: request.headers.get('authorization') ?? undefined }, {
    secrets,
    run: async () => {
      const config = platformConfig();
      if (config === null || !hasDatabase()) return { ok: false, status: 'unconfigured' };
      return indexStep({ source: createRpcSource(config), store: createPgStore(config.chainId), config });
    },
  });
  const status = outcome.ok ? 200 : outcome.status === 'unauthorized' ? 401 : outcome.status === 'step-reported-failure' ? 503 : 500;
  return NextResponse.json(outcome, { status, headers: noStore });
}

export const GET = step;
export const POST = step;
