import type { Metadata } from 'next';
import { Disclosures, Fact, PageHead, Panel, StateNotice, Status, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { PartnerClaimsPanel } from '@/components/platform/partner-claims';
import { DistributionsPanel } from '@/components/platform/pol-claims';
import { site } from '@/lib/config';
import { stage3Config } from '@/lib/platform/config';
import { stagePreviewEnabled } from '@/lib/platform/demo';
import { loadLedger } from '@/lib/platform/ledger';
import { simulatedDistributionPreviews } from '@/lib/platform/simulated';
import { formatAtoms, formatUtc } from '@/lib/platform/format';
import { readDistributions, type DistributionsView } from '@/lib/platform/stage3';
import { distributionsView, ledgerChipNow } from '@/lib/platform/view';

export const metadata: Metadata = {
  title: 'Playpot — Distributions',
  description: 'Partner distributions, launch subsidies and Proof of Liquidity rewards, each shown apart, claimed by wallet.',
};

export const dynamic = 'force-dynamic';

export default async function DistributionsPage() {
  const ledger = await loadLedger();
  const view = distributionsView(ledger, site.tokens);
  const previews = stagePreviewEnabled() ? simulatedDistributionPreviews(site.tokens.pot, process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U') : null;
  // Stage 3 is all or nothing, like stage 2: with any address missing the tab keeps its not-open state rather
  // than showing half a page. A chain that cannot be read is its own state, never a stale figure.
  const stage3 = stage3Config();
  let operating: DistributionsView | null = null;
  let operatingError = false;
  if (stage3) {
    try {
      operating = await readDistributions(stage3);
    } catch {
      operatingError = true;
    }
  }
  const chip = ledgerChipNow(ledger);
  const status = chip ? <span className="chip"><span className={`dot ${chip.live ? 'live' : 'off'}`} />{chip.text}</span> : null;
  return <PlatformShell current="/distributions" status={status}>
    <PageHead title="Distributions" line="Three budgets, three roots, claimed separately." facts={view.state === 'ready' ? <Fact dot="live">{view.asOf}</Fact> : null} />
    {view.state !== 'ready' ? <>
      <StateNotice state={view.state} message={view.message} />
      {/* Stage 3 is read from the chain, not from the PoL ledger: an unindexed or unavailable ledger must not hide it. */}
      {operating && <div className="row c1"><Panel index="01" icon="distributions" title="Your operating distributions" right={<span className="more">Claims are checked before they are sent</span>}><PartnerClaimsPanel distributor={operating.distributor} /></Panel></div>}
      {operating && <OperatingRoots operating={operating} index="02" />}
    </> : <>
      <div className="row c1"><Panel index="01" icon="distributions" title="Your distributions" right={<span className="more">Claims are checked before they are sent</span>}>
        <DistributionsPanel view={view} previews={previews} partner={operating ? <PartnerClaimsPanel distributor={operating.distributor} /> : operatingError ? <div className="notice" role="status"><span className="lbl">The chain could not be read</span><p>The operating distributions are read from the chain on every request. This page shows nothing rather than a figure that may be stale.</p></div> : null} />
      </Panel></div>
      <div className="row c1"><Panel index="02" icon="root" title="Confirmed and proposed roots" right={<span className="more">Proposed · funded at confirmation · confirmed · claimed</span>}>
        <Table caption="Confirmed and proposed roots" empty="No root has been proposed yet." columns={[{ key: 'rootId', label: 'Root', mono: true }, { key: 'epoch', label: 'Epoch' }, { key: 'bucket', label: 'Kind' }, { key: 'status', label: 'Status' }, { key: 'total', label: 'Total', numeric: true }, { key: 'funded', label: 'Funded', numeric: true }, { key: 'claimed', label: 'Claimed', numeric: true }, { key: 'challengeDeadline', label: 'Challenge deadline', mono: true }]}
          rows={[...view.pol.roots].reverse().map(root => ({ ...root, rootId: `#${root.rootId}`, status: <Status kind={root.status === 'Confirmed' ? 'done' : root.status === 'Voided' ? 'off' : 'live'}>{root.status}</Status> }))} />
      </Panel></div>
      {operating && <OperatingRoots operating={operating} index="03" />}
    </>}
    <Disclosures items={view.disclosures} />
  </PlatformShell>;
}

/** A remainder is dust by nature: two places would truncate one atom to 0.00, so it is shown to the last place instead. */
function dust(atoms: string, decimals: number): string {
  if (BigInt(atoms) === BigInt(0)) return formatAtoms(atoms, decimals, 2);
  const rounded = formatAtoms(atoms, decimals, 2);
  return rounded === '0.00' ? formatAtoms(atoms, decimals, decimals) : rounded;
}

/** The operating distribution roots, read from the chain; shown whether or not the PoL ledger is indexed. */
function OperatingRoots({ operating, index }: { operating: DistributionsView; index: string }) {
  return <div className="row c1"><Panel index={index} icon="root" title="Operating distributions" right={<span className="more">Proposed · funded · reviewed · confirmed</span>}>
        <Table caption="Operating distribution roots" empty="No operating distribution has been proposed yet."
          columns={[{ key: 'rootId', label: 'Root', mono: true }, { key: 'epoch', label: 'Epoch' }, { key: 'state', label: 'Status' }, { key: 'asset', label: 'Asset' }, { key: 'leafTotal', label: 'Distributed', numeric: true }, { key: 'remainder', label: 'Remainder', numeric: true }, { key: 'outstanding', label: 'Unclaimed', numeric: true }, { key: 'review', label: 'Review ends', mono: true }]}
          rows={operating.roots.flatMap(root => root.lines.map(line => ({
            rootId: `#${root.rootId}`,
            epoch: `Epoch ${root.epochId}`,
            state: <Status kind={root.state === 'confirmed' ? 'done' : root.state === 'voided' ? 'error' : root.state === 'funded' ? 'live' : 'off'}>{root.state}</Status>,
            asset: line.symbol,
            leafTotal: `${formatAtoms(line.leafTotal, line.decimals, 2)}`,
            remainder: dust(line.remainder, line.decimals),
            outstanding: `${formatAtoms(line.outstanding, line.decimals, 2)}`,
            review: root.reviewDeadline > 0 ? formatUtc(root.reviewDeadline) : '—',
          })))} />
        <p className="t-micro" style={{ marginTop: 10 }}>
          The remainder is what the rounding left behind. It is not given to anyone else and not funded; it stays in the reserve for the next period.
          {operating.truncated ? ' More roots exist than this page reads at once; the list above may be partial.' : ''}
        </p>
      </Panel></div>;
}
