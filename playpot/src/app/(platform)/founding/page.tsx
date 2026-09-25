import type { Metadata } from 'next';
import Link from 'next/link';
import { formatEther } from 'viem';
import { FoundingPanel } from '@/components/platform/founding-panel';
import { stage2Config } from '@/lib/platform/config';
import { chainErrorLine, formatUtc } from '@/lib/platform/format';
import { eligibilityOpen, readSale, salePhase, type SaleView } from '@/lib/platform/stage2';
import { Meter } from '@/components/platform/charts';
import { Icon } from '@/components/platform/icons';
import { Charter, Disclosures, Fact, PageHead, Panel, StatGrid, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { site } from '@/lib/config';
import { stagePreviewEnabled } from '@/lib/platform/demo';
import { SIMULATED_SALE, simulatedFoundingView } from '@/lib/platform/simulated';
import { disclosuresFor } from '@/lib/platform/view';

export const metadata: Metadata = { title: 'Playpot — Founding Sale', description: 'The founding sale opens with stage 2, after the terms are frozen.' };

// Rendered on every request, like the other platform pages, so the stage preview and the demo switches apply at runtime.
export const dynamic = 'force-dynamic';

/**
 * The sale page in its stage-1 state: the decided and draft terms, the use of funds, the subscription form disabled
 * and a sample of what a subscription becomes. With the stage preview on, the same page shows a sale in flight.
 */
export default async function FoundingPage() {
  const config = stage2Config();
  if (config !== null) {
    let sale: SaleView | null = null;
    let error: string | null = null;
    try {
      sale = await readSale(config);
    } catch (caught) {
      console.error('founding sale read failed', caught instanceof Error ? caught.message : caught);
      error = chainErrorLine(caught);
    }
    return <LiveFounding sale={sale} error={error} />;
  }
  const pot = site.tokens.pot;
  const sale = simulatedFoundingView(pot, stagePreviewEnabled());
  const seats = 5;
  const cost = (seats * SIMULATED_SALE.seatPriceEthMilli / 1000).toFixed(2);
  const status = sale.inFlight ? <span className="chip"><span className="dot live" />Stage 2 · Sale open</span> : <span className="chip"><span className="dot off" />Stage 2 · Not open</span>;
  return <PlatformShell current="/founding" status={status}>
    <PageHead title="Founding sale" line={`Seats in a House, bought in ETH, backed by ${pot} principal.`} facts={<Fact dot={sale.inFlight ? 'live' : 'off'}>{sale.inFlight ? `${sale.reserved.toLocaleString('en-US')} of ${SIMULATED_SALE.genesisSeats.toLocaleString('en-US')} seats reserved` : 'Terms not frozen · price, lock and use of funds pending'}</Fact>} />
    <div className="row c1"><Panel index="01" icon="founding" title="The offer" right={<span className="more">Sale reserve frozen · seats, price and lock in draft</span>}>
      <StatGrid items={sale.stats.map(item => ({ label: item.label, value: item.value, note: item.note }))} />
      <div className="kv" style={{ marginTop: 16 }}><span>Reserved of the genesis seats</span><b>{sale.reserved.toLocaleString('en-US')} of {SIMULATED_SALE.genesisSeats.toLocaleString('en-US')}</b></div><Meter fraction={sale.reserved / SIMULATED_SALE.genesisSeats} thick />
      <div className="kv" style={{ marginTop: 14 }}><span>Genesis seats of the cap, ever</span><b>{SIMULATED_SALE.genesisSeats.toLocaleString('en-US')} of {SIMULATED_SALE.seatCap.toLocaleString('en-US')}</b></div><Meter fraction={SIMULATED_SALE.genesisSeats / SIMULATED_SALE.seatCap} thick />
    </Panel></div>
    <div className="row c2" style={{ alignItems: 'start' }}>
      <Panel index="02" icon="ledger" title="Terms" right={<span className="more">Frozen, decided and draft, marked</span>}>
        <Table caption="Sale terms" empty="" columns={[{ key: 'term', label: 'Term' }, { key: 'value', label: 'Value', wrap: true }, { key: 'state', label: 'State' }]} rows={sale.terms.map(row => ({ term: <span className="name">{row.term}</span>, value: row.value, state: <span className={`tag${row.state === 'Draft' ? ' muted' : ' lime'}`}>{row.state}</span> }))} />
        <p className="foot">Seats, lock, cooldown, quotas, eligibility, activation, refund and the two prices side by side. Frozen values come from the decided genesis table; draft values are pending decisions on the sale terms.</p>
      </Panel>
      <Panel index="03" icon="coins" title="Use of funds" right={<span className="tag muted">Draft</span>}>
        <Table caption="Use of funds" empty="" columns={sale.inFlight
          ? [{ key: 'label', label: 'Destination' }, { key: 'share', label: 'Share', numeric: true }, { key: 'amount', label: 'Of the raise', numeric: true }, { key: 'meter', label: '', width: 120 }]
          : [{ key: 'label', label: 'Destination' }, { key: 'share', label: 'Share of the raise', numeric: true }, { key: 'meter', label: '', width: 160 }]}
          rows={sale.useOfFunds.map(row => ({ label: row.label, share: row.share, amount: row.amount, meter: <Meter fraction={row.bps / 10000} className="inline" /> }))} />
        <p className="foot">{sale.inFlight ? 'Amounts follow the raise to date.' : 'Shares are draft until the capital-use policy is decided; amounts appear once the sale has raised anything.'}</p>
      </Panel>
    </div>
    <div className="row c2" style={{ alignItems: 'start' }}>
      <Panel index="04" icon="seat" title="Subscribe" right={<span className="tag muted">{sale.inFlight ? 'Preview' : 'Not open'}</span>}>
        <p className="lead">Whole seats, the cost in ETH at the frozen price, the eligibility check, then the transaction, confirmed in the wallet. Disabled until the sale opens.</p>
        <div className="row c2" style={{ marginTop: 0 }}>
          <div className="field"><label>Seats to subscribe</label><div className="stepper"><button type="button" disabled aria-label="Fewer"><Icon name="minus" /></button><span className="val">{seats}</span><button type="button" disabled aria-label="More"><Icon name="plus" /></button></div><span className="help">{SIMULATED_SALE.potPerSeat.toLocaleString('en-US')} {pot} of principal per seat · {(seats * SIMULATED_SALE.potPerSeat).toLocaleString('en-US')} {pot} locked</span></div>
          <div className="field"><label>Cost in ETH · draft price</label><div className="input"><span>{cost}</span><span className="unit">ETH · {(SIMULATED_SALE.seatPriceEthMilli / 1000).toFixed(2)} per seat</span></div><span className="help">Refunded in full if the soft floor of {SIMULATED_SALE.softFloorSeats.toLocaleString('en-US')} seats is not reached</span></div>
        </div>
        <div className="wallet-row"><button type="button" className="btn" disabled>Subscribe · {seats} seats · {cost} ETH</button><button type="button" className="btn ghost sm" disabled>Claim</button><button type="button" className="btn ghost sm" disabled>Refund</button></div>
        <p className="t-micro" style={{ marginTop: 10 }}>Eligibility and the whitelist proof are checked before the wallet is asked. After settlement, Claim turns an allocation into seats and a Charter; Refund returns the ETH in full if the sale fails.</p>
        <div className="status-line" role="status"><Icon name="info" />Not open. When the sale opens, every write is checked first, then confirmed in a dialog that repeats the amounts, then sent.</div>
      </Panel>
      <Panel index="05" icon="house" title="What a subscription becomes" right={<span className="more">Sample for {seats} seats</span>}>
        <Charter stub="Sample Charter" kicker="Playpot · Founding era" title="A House of your own" sub={`${seats} seats · activated together at T0`} facts={[{ label: 'Seats', value: String(seats) }, { label: 'Locked principal', value: `${(seats * SIMULATED_SALE.potPerSeat).toLocaleString('en-US')} ${pot}` }, { label: 'Minimum lock', value: `${SIMULATED_SALE.lockDays} days` }, { label: 'Exit cooldown', value: `${SIMULATED_SALE.cooldownDays} days` }]} />
        <div style={{ marginTop: 18 }}><Table caption="Timeline" empty="" columns={[{ key: 'step', label: 'Step' }, { key: 'when', label: 'When', wrap: true }, { key: 'state', label: 'State' }]} rows={sale.timeline.map(row => ({ ...row, state: <span className="st"><span className="dot off" />{row.state}</span> }))} /></div>
        <p className="foot">Principal comes back as the same number of {pot} after the lock and the cooldown. <Link href="/house">My House</Link> shows the Charter once the sale has settled.</p>
      </Panel>
    </div>
    <Disclosures items={[disclosuresFor(pot)[0], disclosuresFor(pot)[2]]} />
  </PlatformShell>;
}

/** The sale as the chain holds it: the frozen terms, the raise, the use of funds and the three wallet actions. */
function LiveFounding({ sale, error }: { sale: SaleView | null; error: string | null }) {
  const pot = site.tokens.pot;
  if (sale === null) {
    return <PlatformShell current="/founding" status={<span className="chip"><span className="dot error" />Chain unavailable</span>}>
      <PageHead title="Founding sale" line="The sale is configured, but the chain could not be read." />
      <div className="row c1"><Panel index="01" icon="founding" title="The chain could not be read">
        <div className="notice" role="status"><span className="lbl">No figure is shown rather than a stale one</span><p>{error ?? 'The node did not answer.'} Reload in a moment; nothing about the sale has changed because this page could not read it.</p></div>
      </Panel></div>
    </PlatformShell>;
  }
  const terms = sale.terms;
  const live = sale.open;
  const phase = salePhase(sale);
  const status = <span className="chip"><span className={`dot ${phase.kind}`} />{phase.label}</span>;
  const price = terms ? formatEther(BigInt(terms.priceWeiPerSeat)) : '—';
  const raised = formatEther(BigInt(sale.escrow.received));
  const potPerSeat = (BigInt(sale.seats.potPerSeat) / BigInt(10) ** BigInt(18)).toLocaleString('en-US');
  const days = (seconds: number) => `${Math.round(seconds / 86400).toLocaleString('en-US')} days`;
  const termRows = terms === null ? [] : [
    { term: 'Seats for sale', value: `${terms.seatsForSale.toLocaleString('en-US')} of a cap of ${sale.seats.seatCap.toLocaleString('en-US')}`, state: 'Frozen' },
    { term: 'Price per seat', value: `${price} ETH`, state: 'Frozen' },
    { term: `Principal per seat`, value: `${potPerSeat} ${pot}`, state: 'Frozen' },
    { term: 'Soft floor', value: `${terms.softCapSeats.toLocaleString('en-US')} seats, or every subscriber is refunded in full`, state: 'Frozen' },
    { term: 'Window', value: `${formatUtc(terms.saleStart)} to ${formatUtc(terms.saleEnd)}`, state: 'Frozen' },
    { term: 'Settlement deadline', value: `${formatUtc(terms.settleBy)}; a sale not settled by then is refunded in full`, state: 'Frozen' },
    { term: 'Activation', value: `${formatUtc(terms.activationTime)}; a later claim opens at the next epoch`, state: 'Frozen' },
    { term: 'Minimum lock · exit cooldown', value: `${days(sale.seats.minLockSeconds)} · ${days(sale.seats.exitCooldownSeconds)}`, state: 'Frozen' },
    { term: 'Eligibility', value: eligibilityOpen(terms) ? `A published list; its root is ${terms.eligibilityRoot.slice(0, 10)}…` : 'No list published: nobody may subscribe', state: eligibilityOpen(terms) ? 'Frozen' : 'Closed' },
    { term: 'Terms hash', value: terms.termsHash, state: 'Frozen' },
  ];
  return <PlatformShell current="/founding" status={status}>
    <PageHead title="Founding sale" line={`Seats in a House, bought in ETH, backed by ${pot} principal.`}
      facts={<Fact dot={live ? 'live' : 'off'}>{terms ? `${sale.seatsSold.toLocaleString('en-US')} of ${terms.seatsForSale.toLocaleString('en-US')} seats sold · ${raised} ETH raised` : 'The terms are not frozen yet'}</Fact>} />
    <div className="row c1"><Panel index="01" icon="founding" title="The raise" right={<span className="more">Read at block {sale.blockNumber.toLocaleString('en-US')}</span>}>
      <StatGrid items={[
        { label: 'Seats sold', value: sale.seatsSold.toLocaleString('en-US'), note: terms ? `of ${terms.seatsForSale.toLocaleString('en-US')} for sale` : 'terms not frozen' },
        { label: 'Raised', value: `${raised} ETH`, note: `${sale.allocationCount.toLocaleString('en-US')} allocations` },
        { label: 'Soft floor', value: terms ? terms.softCapSeats.toLocaleString('en-US') : '—', note: terms && sale.seatsSold >= terms.softCapSeats ? 'reached' : 'not reached yet' },
        { label: 'Seats ever issued', value: sale.seats.everIssued.toLocaleString('en-US'), note: `of a cap of ${sale.seats.seatCap.toLocaleString('en-US')}` },
      ]} />
      {terms && <><div className="kv" style={{ marginTop: 16 }}><span>Sold of the seats for sale</span><b>{sale.seatsSold.toLocaleString('en-US')} of {terms.seatsForSale.toLocaleString('en-US')}</b></div><Meter fraction={terms.seatsForSale ? sale.seatsSold / terms.seatsForSale : 0} thick /></>}
    </Panel></div>
    <div className="row c2" style={{ alignItems: 'start' }}>
      <Panel index="02" icon="ledger" title="Terms" right={<span className="more">Frozen at the block they were set</span>}>
        <Table caption="Sale terms" empty="The terms are not frozen yet; nothing here is final." columns={[{ key: 'term', label: 'Term' }, { key: 'value', label: 'Value', wrap: true }, { key: 'state', label: 'State' }]}
          rows={termRows.map(row => ({ term: <span className="name">{row.term}</span>, value: <span className={row.term === 'Terms hash' ? 'mono' : undefined}>{row.value}</span>, state: <span className={`tag${row.state === 'Closed' ? ' muted' : ' lime'}`}>{row.state}</span> }))} />
      </Panel>
      <Panel index="03" icon="coins" title="Where the ETH goes" right={<span className="more">Assigned in the settlement, in one transaction</span>}>
        <Table caption="Use of funds" empty="The uses are part of the terms and appear once they are frozen."
          columns={[{ key: 'label', label: 'Destination' }, { key: 'share', label: 'Share', numeric: true }, { key: 'meter', label: '', width: 140 }]}
          rows={(terms?.uses ?? []).map(use => ({ label: <span className="mono">{use.to}</span>, share: `${(use.bps / 100).toFixed(2)}%`, meter: <Meter fraction={use.bps / 10000} className="inline" /> }))} />
        <div className="defs" style={{ marginTop: 14 }}>
          <div className="r"><span>Received</span><span className="v">{formatEther(BigInt(sale.escrow.received))} ETH</span></div>
          <div className="r"><span>Accepted by the settlement</span><span className="v">{formatEther(BigInt(sale.escrow.accepted))} ETH</span></div>
          <div className="r"><span>Refundable</span><span className="v">{formatEther(BigInt(sale.escrow.refundable))} ETH</span></div>
          <div className="r"><span>Refunded</span><span className="v">{formatEther(BigInt(sale.escrow.refunded))} ETH</span></div>
        </div>
        <p className="foot">Accepted, refundable and refunded always add up to received: every wei is in exactly one of them.</p>
      </Panel>
    </div>
    <div className="row c1"><Panel index="04" icon="seat" title="Subscribe, claim and refund" right={<span className={`tag${live ? ' lime' : ' muted'}`}>{live ? 'Open' : phase.label}</span>}>
      <FoundingPanel sale={sale} />
    </Panel></div>
    <div className="row c1"><Panel index="05" icon="house" title="What a subscription becomes">
      <p className="lead">A claim registers a House for the wallet if it has none, opens a batch of seats, and locks {potPerSeat} {pot} of principal for each one. <Link href="/house">My House</Link> shows it.</p>
    </Panel></div>
    <Disclosures items={[disclosuresFor(pot)[0], disclosuresFor(pot)[2]]} />
  </PlatformShell>;
}
