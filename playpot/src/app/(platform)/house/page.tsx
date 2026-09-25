import type { Metadata } from 'next';
import Link from 'next/link';
import { HousePanel } from '@/components/platform/house-panel';
import { stage2Config } from '@/lib/platform/config';
import { chainErrorLine } from '@/lib/platform/format';
import { readSale, type SaleView } from '@/lib/platform/stage2';
import { Meter } from '@/components/platform/charts';
import { Icon } from '@/components/platform/icons';
import { Charter, Disclosures, Fact, PageHead, Panel, StatGrid, Status, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { site } from '@/lib/config';
import { stagePreviewEnabled } from '@/lib/platform/demo';
import { SIMULATED_HOUSE, SIMULATED_SALE, simulatedHouseView } from '@/lib/platform/simulated';
import { disclosuresFor } from '@/lib/platform/view';

export const metadata: Metadata = { title: 'Playpot — My House', description: 'Charter, seats, principal and history of a House; opens with stage 2.' };

// Rendered on every request, like the other platform pages, so the stage preview and the demo switches apply at runtime.
export const dynamic = 'force-dynamic';

const holds = (pot: string): readonly Readonly<{ label: string; text: string }>[] => [
  { label: 'Charter', text: 'The certificate of a House, numbered at settlement and claimed by allocation id.' },
  { label: 'Seats', text: 'Whole seats in batches; each batch keeps its own activation and lock dates.' },
  { label: 'Locked principal', text: `${SIMULATED_SALE.potPerSeat.toLocaleString('en-US')} ${pot} per seat in the draft terms, returned as the same number of ${pot} after the lock and the cooldown, never as ETH.` },
  { label: 'Effective seat time', text: 'Seats times epochs held, finalized at each epoch close; this is the voting weight.' },
  { label: 'Share of seat time', text: 'Your seat time against all active seats; the share of operating distributions and growth votes.' },
  { label: 'History', text: 'Seat time, share and distribution per epoch, from activation on.' },
];

/** The House page in its stage-1 state: no House exists before the founding sale settles. With the stage preview on, a House. */
export default async function HousePage() {
  const config = stage2Config();
  if (config !== null) {
    let sale: SaleView | null = null;
    let error: string | null = null;
    try {
      sale = await readSale(config);
    } catch (caught) {
      console.error('house sale read failed', caught instanceof Error ? caught.message : caught);
      error = chainErrorLine(caught);
    }
    return <LiveHouse sale={sale} error={error} />;
  }
  const pot = site.tokens.pot;
  const preview = stagePreviewEnabled() ? simulatedHouseView(pot, process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U') : null;
  const actions = ['Open seats', 'Request exit', 'Withdraw principal'];
  return <PlatformShell current="/house" status={<span className="chip"><span className={`dot ${preview ? 'live' : 'off'}`} />{preview ? 'Stage 2 · House active' : 'Stage 2 · Not open'}</span>}>
    <PageHead title="My House" line="Your Charter, seats, principal and history." facts={<Fact dot="off">{preview ? `${preview.charter} · ${SIMULATED_HOUSE.seats} seats · Activated Epoch ${SIMULATED_HOUSE.activationEpoch}` : 'No House yet · opens with the founding sale'}</Fact>} />
    {preview ? <>
      <div className="row c21" style={{ alignItems: 'start' }}>
        <Panel index="01" icon="seat" title="Seats and principal" right={<span className="more">One batch, activated together at T0</span>}>
          <StatGrid items={preview.stats.slice(0, 4).map(item => ({ label: item.label, value: item.value, note: item.note }))} />
          <div className="row c2" style={{ marginTop: 14 }}>
            {preview.stats.slice(4).map(item => <div className="stat" key={item.label}><div className="lbl">{item.label}</div><div className="v">{item.value}</div><div className="n">{item.note}</div><Meter fraction={item.label.includes('Share') ? SIMULATED_HOUSE.history[0].weightShare / 10000 : (SIMULATED_HOUSE.currentEpoch - SIMULATED_HOUSE.activationEpoch) / 12} /></div>)}
          </div>
        </Panel>
        <Charter stub="Founding Charter" kicker="Playpot · Founding era" title="House of a founding partner" sub={`Activated Epoch ${SIMULATED_HOUSE.activationEpoch}`} facts={[{ label: 'Seats', value: String(SIMULATED_HOUSE.seats) }, { label: 'Locked principal', value: `${(SIMULATED_HOUSE.seats * SIMULATED_HOUSE.potPerSeat).toLocaleString('en-US')} ${pot}` }, { label: 'Minimum lock', value: `${SIMULATED_HOUSE.lockDays} days` }, { label: 'Exit cooldown', value: `${SIMULATED_HOUSE.cooldownDays} days` }]} />
      </div>
      <div className="row c2">
        <Panel index="02" icon="ledger" title="Batches" right={<span className="more">Each batch keeps its own dates</span>}>
          <Table caption="Seat batches" empty="" columns={[{ key: 'batch', label: 'Batch' }, { key: 'seats', label: 'Seats', numeric: true }, { key: 'principal', label: 'Principal', numeric: true }, { key: 'activated', label: 'Activated' }, { key: 'lockEnd', label: 'Min lock end' }, { key: 'status', label: 'Status' }]} rows={[{ batch: <span className="name">Genesis</span>, seats: String(SIMULATED_HOUSE.seats), principal: `${(SIMULATED_HOUSE.seats * SIMULATED_HOUSE.potPerSeat).toLocaleString('en-US')} ${pot}`, activated: `Epoch ${SIMULATED_HOUSE.activationEpoch}`, lockEnd: `Epoch ${Math.ceil((SIMULATED_HOUSE.activationEpoch * SIMULATED_HOUSE.epochDays + SIMULATED_HOUSE.lockDays) / SIMULATED_HOUSE.epochDays)}`, status: <Status kind="live">Active</Status> }]} />
        </Panel>
        <Panel index="03" icon="chart" title="History" right={<span className="more">Finalized seat time per epoch</span>}>
          <Table caption="House history" empty="" columns={[{ key: 'epoch', label: 'Epoch' }, { key: 'seatTime', label: 'Seat time', numeric: true }, { key: 'share', label: 'Share', numeric: true }, { key: 'distribution', label: 'Distribution', numeric: true }]} rows={preview.history} />
        </Panel>
      </div>
    </> : <div className="row c21" style={{ alignItems: 'start' }}>
      <Panel index="01" icon="house" title="Your House" right={<span className="tag muted">Not open</span>}>
        <div className="notice" role="status"><span className="lbl">No House before the founding sale</span><p>Houses, Charters and seats are created when the founding sale settles. Connect the wallet that subscribed and your Charter, each batch of seats, the locked principal and the activation and exit dates appear here.</p></div>
        <div className="wallet-row"><Link className="btn ghost sm" href="/founding">Read the sale terms<Icon name="arrow" /></Link><span className="t-micro">Stage 2 · terms not frozen</span></div>
      </Panel>
      <Panel index="02" icon="seat" title="What a House holds">
        <div className="defs">{holds(pot).map(item => <div className="r" key={item.label}><span>{item.label}</span><span className="v">{item.text}</span></div>)}</div>
      </Panel>
    </div>}
    <div className="row c1">
      <Panel index={preview ? '04' : '03'} icon="shield" title="Actions" right={<span className="tag muted">{preview ? 'Preview' : 'Not open'}</span>}>
        <p className="lead">{preview ? 'What this House can do. Every action is checked first, confirmed in a dialog that repeats the amounts, then sent; its status line names the result.' : 'What a House can do once the contracts exist. Every action is checked first, confirmed in a dialog that repeats the amounts, then sent; its status line names the result.'}</p>
        <div className="wallet-row" style={{ marginTop: 0 }}>{actions.map(action => <button key={action} type="button" className="btn ghost sm" disabled>{action}</button>)}</div>
        <div className="status-line" role="status"><Icon name="info" />{preview ? 'Inside the minimum lock until Epoch 7: no exit can be requested yet. ' : 'No House exists before the founding sale. '}Open seats adds a batch from {pot} you already hold, inside the cap; request exit checkpoints seat time first; withdraw principal returns the same number of {pot} after the cooldown.</div>
      </Panel>
    </div>
    <Disclosures items={[disclosuresFor(pot)[0], disclosuresFor(pot)[2]]} />
  </PlatformShell>;
}

/** The House as the chain holds it for the connected wallet: its Charter, its batches and its three actions. */
function LiveHouse({ sale, error }: { sale: SaleView | null; error: string | null }) {
  const pot = site.tokens.pot;
  if (sale === null) {
    return <PlatformShell current="/house" status={<span className="chip"><span className="dot error" />Chain unavailable</span>}>
      <PageHead title="My House" line="The platform is configured, but the chain could not be read." />
      <div className="row c1"><Panel index="01" icon="house" title="The chain could not be read">
        <div className="notice" role="status"><span className="lbl">No figure is shown rather than a stale one</span><p>{error ?? 'The node did not answer.'} Reload in a moment; nothing about your House has changed because this page could not read it.</p></div>
      </Panel></div>
    </PlatformShell>;
  }
  const days = (seconds: number) => `${Math.round(seconds / 86400).toLocaleString('en-US')} days`;
  const potPerSeat = (BigInt(sale.seats.potPerSeat) / BigInt(10) ** BigInt(18)).toLocaleString('en-US');
  return <PlatformShell current="/house" status={<span className="chip"><span className="dot live" />Stage 2 · Live</span>}>
    <PageHead title="My House" line="Your Charter, seats, principal and the dates that govern them."
      facts={<Fact dot="live">{`${sale.seats.everIssued.toLocaleString('en-US')} seats ever issued · ${potPerSeat} ${pot} locked per seat · ${days(sale.seats.minLockSeconds)} lock, ${days(sale.seats.exitCooldownSeconds)} cooldown`}</Fact>} />
    <div className="row c1"><Panel index="01" icon="house" title="Your House" right={<span className="more">Read from the chain for the connected wallet</span>}>
      <HousePanel sale={sale} potSymbol={pot} />
    </Panel></div>
    <div className="row c2" style={{ alignItems: 'start' }}>
      <Panel index="02" icon="seat" title="What a House holds">
        <div className="defs">{holds(pot).map(item => <div className="r" key={item.label}><span>{item.label}</span><span className="v">{item.text}</span></div>)}</div>
      </Panel>
      <Panel index="03" icon="shield" title="What each action does">
        <div className="defs">
          <div className="r"><span>Open seats</span><span className="v">Starts a batch once its activation time has passed. Anyone may send it; it only ever starts the minimum lock, and the seats begin earning from that block.</span></div>
          <div className="r"><span>Request exit</span><span className="v">For a whole number of seats, after the minimum lock. Those seats stop earning at once — the seat-time is checkpointed first — and the cooldown starts. The rest of the batch keeps earning.</span></div>
          <div className="r"><span>Withdraw principal</span><span className="v">After the cooldown, returns the principal of the seats that left, as the same number of {pot}, to the House that locked it and to nobody else.</span></div>
        </div>
        <p className="foot">Every action is checked against the chain before your wallet is asked, and its status line names the result. <Link href="/founding">The founding sale</Link> is where an allocation becomes a House.</p>
      </Panel>
    </div>
    <Disclosures items={[disclosuresFor(pot)[0], disclosuresFor(pot)[2]]} />
  </PlatformShell>;
}
