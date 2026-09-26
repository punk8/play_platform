import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { Columns, Meter, Ring, Sparkbars, Trend } from '@/components/platform/charts';
import { FlowDiagram } from '@/components/platform/flow';
import { Icon } from '@/components/platform/icons';
import { Disclosures, Fact, PageHead, Panel, SourceTags, StatGrid, StateNotice, Status, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { site } from '@/lib/config';
import { rollpotConfig } from '@/lib/rollpot/config';
import { stage2Config } from '@/lib/platform/config';
import { loadLedger } from '@/lib/platform/ledger';
import { readSale, salePhase } from '@/lib/platform/stage2';
import { CHART_EPOCHS, epochProgress, ledgerChipNow, ledgerMeters, overviewCharts, overviewView } from '@/lib/platform/view';

export const metadata: Metadata = {
  title: 'Playpot — Kingdom Overview',
  description: 'The dApps on Playpot, their real contributions, the approved costs, the capital allocation and what the platform paid out.',
};

// The ledger is read on every request; nothing here is cached or estimated.
export const dynamic = 'force-dynamic';

function kindOf(status: string): 'live' | 'done' | 'off' | 'none' {
  return /open|live|in review/i.test(status) ? 'live' : /closed|confirmed/i.test(status) ? 'done' : /planned|not open|future/i.test(status) ? 'off' : 'none';
}

export default async function KingdomOverviewPage() {
  const ledger = await loadLedger();
  const view = overviewView(ledger, site.tokens);
  const progress = epochProgress(ledger);
  const chip = ledgerChipNow(ledger);
  const status = chip ? <span className="chip"><span className={`dot ${chip.live ? 'live' : 'off'}`} />{chip.text}</span> : null;
  // A stalled index would otherwise keep counting down from its last block.
  const stale = chip !== null && !chip.live;
  return <PlatformShell current="/kingdom" status={status}>
    <PageHead title="Kingdom overview" facts={view.state === 'ready' ? <>
      {progress.epochId !== null && <div className="clock" aria-label="Epoch clock">
        <Ring fraction={progress.fraction} text={progress.day !== null && progress.days !== null ? `${progress.day}/${progress.days}` : '—'} label={progress.day !== null ? `Day ${progress.day} of ${progress.days}` : progress.label} />
        <div><div className="l1">Epoch {progress.epochId} · {stale ? 'Last indexed' : 'Open'}{progress.day !== null ? ` · Day ${progress.day} of ${progress.days}` : ''}</div><div className="l2">{stale ? 'Not following the chain' : `${progress.toClose ?? '—'} to close`}<small>closes {progress.closesAt ?? '—'}</small></div></div>
      </div>}
      <Fact dot="live">{view.asOf}</Fact>
    </> : null} />

    {view.state !== 'ready' ? <StateNotice state={view.state} message={view.message} /> : <OverviewBody ledger={ledger} view={view} progress={progress} />}
    <Disclosures items={view.disclosures} />
  </PlatformShell>;
}

type Ready = Extract<ReturnType<typeof overviewView>, { state: 'ready' }>;

/**
 * The five things V0.4 p37 asks of the overview: the dApps, their real contributions, the approved operating costs,
 * the capital allocation and the outcomes. Supply, buckets, root details and sale terms live on their own pages.
 */
/** The founding sale as a visitor should read it (the window, not only the contract's state), or "Not open" until a sale contract is configured. */
async function saleLabel(): Promise<string> {
  const config = stage2Config();
  if (config === null) return 'Not open';
  try {
    const phase = salePhase(await readSale(config));
    return phase.kind === 'live' ? 'Open' : phase.label;
  } catch {
    return 'Chain unavailable';
  }
}

async function OverviewBody({ ledger, view, progress }: { ledger: Awaited<ReturnType<typeof loadLedger>>; view: Ready; progress: ReturnType<typeof epochProgress> }) {
  // Neither the draw nor the sale is described as closed once it is live: both labels follow the configuration and the chain.
  const rollpotLive = rollpotConfig() !== null;
  const founding = await saleLabel();
  const charts = overviewCharts(ledger);
  const meters = ledgerMeters(ledger);
  const open = charts.columns.find(column => column.partial) ?? null;
  const allTime = charts.trend.points.length ? charts.trend.points[charts.trend.points.length - 1].display : '—';
  const closed = charts.columns.filter(column => !column.partial);
  // The charts draw the latest epochs; the sparkline's caption names its range and its highest epoch.
  const recent = charts.columns.slice(-CHART_EPOCHS);
  const peak = recent.length ? recent.reduce((best, column) => (column.value > best.value ? column : best), recent[0]) : null;
  const unit = ledger.assets?.unit.symbol ?? 'U';
  const pot = site.tokens.pot;
  const strip = (value: string, symbol: string) => value.replace(` ${symbol}`, '');
  const live = view.dapps.filter(dapp => dapp.kind !== 'Planned').length;
  const inReview = ledger.roots.filter(root => root.status === 'proposed').length;
  const transfers = view.contributions.reduce((sum, row) => sum + Number(row.events), 0);
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  // A draft sale has no frozen terms to read, whether or not its contract is deployed.
  const draft = founding === 'Not open' || founding === 'Terms not frozen';
  return <>
    <div className="panel console" aria-label="Ledger">
      <div className="head"><span>Ledger · this epoch and all time</span><b>dApps · contributions · costs · allocation · outcomes</b></div>
      <div className="grid">
        <div className="cell"><div className="lbl">dApps on the platform</div><div className="v">{live}<small>live</small></div><div className="n">{view.dapps.length - live} planned · Rollpot is the first, self-operated dApp · each contributes the rate frozen in its agreement</div></div>
        <div className="cell"><div className="lbl">Contributions · {open ? open.label : 'this epoch'}</div><div className="v">{open ? open.display.replace(` ${unit}`, '') : '0.00'}<small>{unit}</small></div><div className="n">{open ? open.tip.split(' · ').slice(-1)[0] : 'No open epoch'} · qualified contributions swept from the dApps&apos; receivers</div><Meter fraction={progress.fraction} /><div className="kv"><span>{progress.day !== null ? `Day ${progress.day} of ${progress.days}` : 'Epoch progress'}</span><b>{(progress.fraction * 100).toFixed(1)}%</b></div></div>
        <div className="cell"><div className="lbl">Contributions · all time</div><div className="v">{allTime.replace(` ${unit}`, '')}<small>{unit}</small></div><div className="n">{plural(closed.length, 'closed epoch')} since T0 · {plural(transfers, 'transfer')}</div><Sparkbars values={charts.epochValues} partialLast={Boolean(open)} ariaLabel="Contributions per epoch" /><div className="kv"><span>{recent.length > 1 ? `Epochs ${recent[0].label.replace('Epoch ', '')} → ${recent[recent.length - 1].label.replace('Epoch ', '')}` : recent[0]?.label ?? 'No epoch yet'}</span><b>{peak && peak.value > 0 ? `peak ${peak.display.replace(` ${unit}`, '')} · ${peak.label}` : recent.length ? 'no contributions in these epochs' : '—'}</b></div></div>
        <div className="cell"><div className="lbl">Approved operating costs · all time</div><div className="v">{strip(view.costs.total, unit)}<small>{unit}</small></div><div className="n">{view.costs.rows.length ? `${view.costs.rows.length} approved budget line${view.costs.rows.length === 1 ? '' : 's'} · deducted before anything is allocated` : 'No approved cost budget yet · costs are zero until a budget is approved and published'}</div></div>
        <div className="cell"><div className="lbl">F_available · all time</div><div className="v">{strip(view.capital.total.fAvailable, unit)}<small>{unit}</small></div><div className="n">Unallocated {view.capital.total.unallocated} · the surplus the published policy splits into retained, buyback, PoL, growth and partners</div><Meter fraction={meters.allocated} /><div className="kv"><span>Allocated by the policy</span><b>{(meters.allocated * 100).toFixed(2)}%</b></div></div>
        <div className="cell"><div className="lbl"><abbr title="Proof of Liquidity">PoL</abbr> confirmed · claimed</div><div className="v">{strip(view.outcomes.polConfirmed, pot)}<small>{pot}</small></div><div className="n">{view.outcomes.polClaimed} claimed across {plural(view.outcomes.claims, 'claim')} · {plural(view.outcomes.rootsConfirmed, 'root')} confirmed</div><Meter fraction={meters.claimRate} /><div className="kv"><span>Claim rate</span><b>{(meters.claimRate * 100).toFixed(2)}%</b></div></div>
      </div>
    </div>

    <div className="row c2 charts">
      <Panel index="01" icon="chart" title={`Contributions per epoch · ${unit}`} right={<span className="more">{open ? `${open.label} to date` : 'All epochs closed'}</span>}>
        <div className="viz-scroll"><Columns columns={recent} ariaLabel={`Contributions per epoch, ${recent.length > 1 ? `${recent[0].label} to ${recent[recent.length - 1].label}` : recent[0]?.label ?? 'none yet'}: ${recent.map(column => `${column.label} ${column.display}`).join(', ')}`} /></div>
        <div className="viz-legend"><span><i />Closed epoch</span><span><i className="partial" />Open epoch, to date</span></div>
      </Panel>
      <Panel index="02" icon="chart" title={`Cumulative since T0 · ${unit}`} right={<span className="more">Epoch resolution</span>}>
        <div className="viz-scroll"><Trend points={charts.trend.points} marks={charts.trend.marks} ariaLabel={`Cumulative contributions rising to ${allTime}`} /></div>
        <p className="viz-caption">Each point is an epoch close; the last point is the ledger at block {progress.asOfBlock ?? '—'}. Hover a point for the running total.</p>
      </Panel>
    </div>

    <div className="row c1">
      <Panel index="03" icon="kingdom" title="dApps on the platform" more={{ href: '/api/platform/ledger', label: 'Public ledger' }}>
        <p className="lead">Self-operated, partner and planned dApps, each with the contribution rate frozen in its agreement.</p>
        <Table caption="dApps on the platform" empty="No dApp is registered yet." columns={[
          { key: 'name', label: 'dApp' }, { key: 'kind', label: 'Kind' }, { key: 'contributionRate', label: 'Contribution rate', numeric: true },
          { key: 'thisEpoch', label: 'This epoch', numeric: true }, { key: 'allTime', label: 'All time', numeric: true },
          { key: 'polConfirmed', label: 'PoL confirmed', numeric: true }, { key: 'polClaimed', label: 'PoL claimed', numeric: true }, { key: 'status', label: 'Status' },
        ]} rows={view.dapps.map(dapp => ({ ...dapp, name: <span className="name">{dapp.name}{dapp.kind === 'Self-operated' && <small>The daily draw · first dApp</small>}</span>, status: <Status kind={dapp.kind === 'Planned' ? 'off' : 'live'}>{dapp.kind === 'Planned' ? 'Planned' : 'Live'}</Status> }))} />
        <SourceTags play={view.rollpotSource} pot={view.polSource} />
        <p className="foot">The two tokens are unrelated. {site.tokens.play} is Rollpot&apos;s own reward, {rollpotConfig()?.playSeason ? 'delivered automatically after each round' : 'delivered once its contract is live'}; {pot} incentives come from the platform&apos;s reward reserve and are claimed here after each epoch.</p>
      </Panel>
    </div>

    <div className="row c2">
      <section className="panel feature"><div className="text"><div className="lbl">04 · The first dApp · {rollpotLive ? 'Live' : 'Round #1 not open yet'}</div><h3>Rollpot, the daily draw on Playpot</h3><p>One ticket, one round a day, one winner drawn from every ticket in the round. The platform records its contributions and pays its users their {pot}.</p>
        <div className="facts"><div><Icon name="ticket" />1 {unit} per ticket</div><div><Icon name="calendar" />One draw a day</div><div><Icon name="coins" />{site.tokens.play} rewards each round</div><div><Icon name="treasury" />{view.dapps[0]?.contributionRate ?? '—'} contributed</div></div>
        <div className="cta"><Link className="btn sm" href={site.rollpotPath}>{rollpotLive ? 'Play today’s round' : 'Reserve a free early ticket'}<Icon name="arrow" /></Link></div></div>
        <div className="shot"><Image unoptimized src="/playpot/step-tickets.png" width={1448} height={1086} alt="Rollpot tickets" style={{ objectFit: 'contain', border: 0, borderRadius: 0 }} /></div>
      </section>
      <Panel index="05" icon="founding" title="The founding sale" right={<span className={`tag${founding === 'Open' ? ' lime' : ' muted'}`}>{founding}</span>}>
        <p className="lead">{draft
          ? <>Seats in a House, bought in ETH and backed by {pot} principal. The sale opens {founding === 'Not open' ? 'with stage 2, ' : ''}after the terms are frozen; the reserve behind the seats is decided, the price and the lock are still draft.</>
          : <>Seats in a House, bought in ETH and backed by {pot} principal, on the terms the sale contract froze.</>}</p>
        <p className="foot" style={{ marginTop: 0 }}>The terms, the use of funds and what a subscription becomes are on the sale page; a House and its seats appear on My House once the sale has settled.</p>
        <div style={{ marginTop: 16 }}><Link className="btn ghost sm" href="/founding">{draft ? 'Read the draft terms' : 'Read the terms'}<Icon name="arrow" /></Link></div>
      </Panel>
    </div>

    <div className="row c2">
      <Panel index="06" icon="ledger" title="Real contributions" more={{ href: '/treasury', label: 'Every transfer' }}>
        <Table caption="Contributions per epoch" empty="No contribution has been recorded yet." columns={[{ key: 'epoch', label: 'Epoch' }, { key: 'status', label: 'Status' }, { key: 'amount', label: 'Contributions', numeric: true }, { key: 'events', label: 'Transfers', numeric: true }, { key: 'root', label: 'Reward root' }]}
          rows={[...view.contributions].reverse().map(row => { const epoch = ledger.epochs.find(candidate => `Epoch ${candidate.epochId}` === row.epoch); const roots = epoch ? epoch.roots : []; return { ...row, epoch: <span className="name">{row.epoch}</span>, status: <Status kind={kindOf(row.status)}>{row.status}</Status>, root: roots.length ? `${roots.map(root => `#${root.rootId}`).join(', ')} · ${roots.every(root => root.status === 'confirmed') ? 'confirmed' : 'in review'}` : <span className="muted">Proposed after close</span> }; })} />
      </Panel>
      <Panel index="07" icon="ledger" title="Approved operating costs" more={{ href: '/treasury', label: 'Operating ledger' }}>
        <p className="lead">Costs are deducted only from budgets that were approved and published before the epoch closed; each line names its epoch and its purpose.</p>
        <Table caption="Approved operating costs" empty={view.costs.note} columns={[{ key: 'epoch', label: 'Epoch' }, { key: 'label', label: 'Budget line', wrap: true }, { key: 'amount', label: 'Amount', numeric: true }]} rows={view.costs.rows.map(row => ({ ...row, epoch: <span className="name">{row.epoch}</span> }))} />
        {view.costs.rows.length > 0 && <p className="foot">{view.costs.note}</p>}
      </Panel>
    </div>

    <div className="row c1">
      <Panel index="08" icon="ledger" title="Capital allocation · F_available and its split" more={{ href: '/treasury', label: 'Operating ledger' }}>
        <p className="lead">At each epoch close the surplus is split by the published policy into five budgets; whatever the policy does not name stays unallocated and is carried, not distributed.</p>
        <Table caption="Capital allocation" empty="No epoch has closed yet." columns={[
          { key: 'epoch', label: 'Epoch' }, { key: 'fNew', label: 'F_new', numeric: true }, { key: 'fAvailable', label: 'F_available', numeric: true },
          { key: 'retained', label: 'Retained', numeric: true }, { key: 'buyback', label: 'Buyback', numeric: true }, { key: 'pol', label: 'PoL', numeric: true },
          { key: 'growth', label: 'Growth', numeric: true }, { key: 'partner', label: 'Partners', numeric: true }, { key: 'unallocated', label: 'Unallocated', numeric: true },
        ]} rows={view.capital.rows.map(row => ({ ...row, epoch: <span className="name">{row.epoch}</span> }))} />
        <p className="foot">{view.capital.note}</p>
      </Panel>
    </div>

    <div className="row c1">
      <Panel index="09" icon="root" title="Business outcomes · reward roots" more={{ href: '/distributions', label: 'All roots' }}>
        <StatGrid items={[
          { label: 'Roots confirmed', value: String(view.outcomes.rootsConfirmed), note: 'Confirmed by the multisig after each challenge period' },
          { label: 'PoL confirmed', value: strip(view.outcomes.polConfirmed, pot), unit: pot, note: 'One PoL root and one launch fill per epoch' },
          { label: 'PoL claimed', value: strip(view.outcomes.polClaimed, pot), unit: pot, note: `${(meters.claimRate * 100).toFixed(2)}% · ${plural(view.outcomes.claims, 'claim')} on chain`, meter: { fraction: meters.claimRate } },
          { label: 'In review', value: String(inReview), note: 'Roots inside their challenge period' },
        ]} />
      </Panel>
    </div>

    <div className="row c1">
      <Panel index="10" icon="shield" title="How the Kingdom works" right={<span className="more">Nothing is paid before it is funded</span>}>
        <div className="viz-scroll"><FlowDiagram dapps={ledger.protocols.map(protocol => ({ name: protocol.name, sub: `${protocol.kind === 'self-operated' ? 'Self-operated' : protocol.kind === 'partner' ? 'Partner' : 'Planned'}${protocol.contributionRateBps !== null ? ` · ${(protocol.contributionRateBps / 100).toFixed(2)}%` : ''}`, live: protocol.kind !== 'planned' }))} policyFrozen={ledger.epochs.some(epoch => Object.values(epoch.ledger.policy).some(Boolean))} polLive={view.outcomes.rootsConfirmed > 0} /></div>
        <div className="steps">
          <div className="step-c"><span className="lbl">01</span><h3><Icon name="dice" />dApps contribute</h3><p>Each dApp pushes its agreed share of real revenue to its own receiver, the address that attributes every contribution.</p><div className="flow-l">Revenue → Receiver</div></div>
          <div className="step-c"><span className="lbl">02</span><h3><Icon name="treasury" />The treasury records</h3><p>Contributions are swept into the vault and attributed to the epoch they arrived in. Costs are deducted only from approved, published budgets.</p><div className="flow-l">Receiver → Vault</div></div>
          <div className="step-c"><span className="lbl">03</span><h3><Icon name="ledger" />Budgets are frozen</h3><p>At epoch close, F_available is computed and split by the published policy: retained, buyback, PoL, growth and partners. Unfrozen shares stay unallocated.</p><div className="flow-l">Vault → Budgets</div></div>
          <div className="step-c"><span className="lbl">04</span><h3><Icon name="root" />Roots are confirmed, then claimed</h3><p>Every distribution is funded first, open to challenge, confirmed by the multisig and claimed by wallet, leaf by leaf.</p><div className="flow-l">Root → Wallet</div></div>
        </div>
      </Panel>
    </div>
  </>;
}
