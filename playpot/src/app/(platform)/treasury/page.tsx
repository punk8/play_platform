import type { Metadata } from 'next';
import { Meter, StepLine } from '@/components/platform/charts';
import { Disclosures, Fact, PageHead, Panel, StatGrid, StateNotice, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { site } from '@/lib/config';
import { stagePreviewEnabled } from '@/lib/platform/demo';
import { buybackAddress, platformConfig, stage2Config } from '@/lib/platform/config';
import { loadLedger } from '@/lib/platform/ledger';
import { readTreasuryLive, withTreasuryLive } from '@/lib/platform/treasury-live';
import { SIMULATED_TREASURY, simulatedTreasuryPreview } from '@/lib/platform/simulated';
import { ledgerChipNow, ledgerMeters, treasuryView } from '@/lib/platform/view';

export const metadata: Metadata = {
  title: 'Playpot — Treasury',
  description: 'External net assets, payables, supply, reward inventory, buybacks by destination, the seat counters and the F_available ledger of the Playpot platform.',
};

export const dynamic = 'force-dynamic';

export default async function TreasuryPage() {
  const indexed = await loadLedger();
  // Stage-2 seats and stage-3 buybacks are read live; the indexed ledger covers stage 1. The bundled rehearsal
  // ledger keeps its own figures.
  const platform = platformConfig();
  let ledger = indexed;
  if (!indexed.simulated && (stage2Config() || buybackAddress())) {
    try {
      ledger = withTreasuryLive(indexed, await readTreasuryLive(stage2Config(), buybackAddress(), platform));
    } catch (error) {
      console.error('treasury live read failed', error instanceof Error ? error.message : error);
    }
  }
  const view = treasuryView(ledger, site.tokens);
  const meters = ledgerMeters(ledger);
  const preview = stagePreviewEnabled() ? simulatedTreasuryPreview(site.tokens.pot) : null;
  const pot = site.tokens.pot;
  const unit = ledger.assets?.unit.symbol ?? 'U';
  const strip = (value: string, symbol: string) => value.replace(` ${symbol}`, '');
  const chip = ledgerChipNow(ledger);
  const status = chip ? <span className="chip"><span className={`dot ${chip.live ? 'live' : 'off'}`} />{chip.text}</span> : null;
  return <PlatformShell current="/treasury" status={status}>
    <PageHead title={`Treasury and ${pot}`} facts={view.state === 'ready' ? <Fact dot="live">Snapshot · {view.asOf}</Fact> : null} />
    {view.state !== 'ready' ? <StateNotice state={view.state} message={view.message} /> : <>
      <div className="panel console" aria-label="Treasury at a glance">
        <div className="head"><span>Treasury · balances beside recorded flows, never substituted for each other</span></div>
        <div className="grid">
          <div className="cell"><div className="lbl">Vault balance · snapshot</div><div className="v">{view.netAssets[0] ? strip(view.netAssets[0].balance, unit) : '0.00'}<small>{unit}</small></div><div className="n">{view.netAssets[0] ? `Recorded revenue ${view.netAssets[0].recorded} · withdrawn ${view.netAssets[0].withdrawn}` : 'No qualified asset has been recorded yet'}</div></div>
          <div className="cell"><div className="lbl">Reward reserve</div><div className="v">{strip(view.reserve.balance, pot)}<small>{pot}</small></div><div className="n">Released so far {view.reserve.released}, only against confirmed reservations · {view.reserve.runway}</div><Meter fraction={meters.reserveReleased} second={meters.reserveReserved} /><div className="kv"><span>Released · reserved</span><b>{(meters.reserveReleased * 100).toFixed(2)}% · {(meters.reserveReserved * 100).toFixed(2)}%</b></div></div>
          <div className="cell"><div className="lbl">Complete supply</div><div className="v">{view.supply ? strip(view.supply.complete, pot) : '—'}<small>{pot}</small></div><div className="n">{view.supply ? `Total ${view.supply.total} · committed, not minted ${view.supply.committed}` : 'The supply has not been read yet'}</div><Meter fraction={meters.supplyOfMax} /><div className="kv"><span>Of {view.supply ? view.supply.max : '—'} effective maximum</span><b>{(meters.supplyOfMax * 100).toFixed(2)}%</b></div></div>
          <div className="cell"><div className="lbl">Monthly commitments{view.monthly ? ` · ${view.monthly.month}` : ''}</div><div className="v">{view.monthly ? strip(view.monthly.committed, pot) : '—'}<small>{pot}</small></div><div className="n">Reward roots reserved and {pot} bought for partners this month, against two percent of the month-start complete supply</div><Meter fraction={meters.monthlyUsed} /><div className="kv"><span>Of {view.monthly ? view.monthly.cap : '—'} cap{view.monthly?.capPending ? ' · set at first use' : ''}</span><b>{view.monthly ? view.monthly.used : '—'}</b></div></div>
          <div className="cell"><div className="lbl">Payables · confirmed rewards</div><div className="v">{strip(view.payables, pot)}<small>{pot}</small></div><div className="n">Funded into the distributor and not yet claimed</div></div>
          <div className="cell"><div className="lbl">Locked principal</div><div className="v">{strip(view.principal.value, pot)}<small>{pot}</small></div><div className="n">{view.principal.note}</div></div>
        </div>
      </div>

      <div className="row c2">
        <Panel index="01" icon="treasury" title="External net assets" right={<span className="more">Events beside the snapshot</span>}>
          <p className="lead">Qualified assets held by the treasury vault. Principal, escrowed sale funds and user claims never live here.</p>
          <Table caption="External net assets" empty="No qualified asset has been recorded yet." columns={[{ key: 'asset', label: 'Asset' }, { key: 'recorded', label: 'Recorded revenue', numeric: true }, { key: 'withdrawn', label: 'Withdrawn', numeric: true }, { key: 'balance', label: 'Vault balance (snapshot)', numeric: true }]} rows={view.netAssets} />
          <p className="foot">Restricted external assets: {view.restricted}. Strategy positions and their restrictions are listed here from stage 4; until then every external asset is unrestricted.</p>
        </Panel>
        <Panel index="02" icon="coins" title="Buybacks by destination" right={<span className="tag muted">Stage 3</span>}>
          <p className="lead">{view.buybackNote} Burned {pot} lowers the effective maximum for good; the other three destinations keep it in circulation.</p>
          <Table caption="Buybacks" empty="" columns={[{ key: 'label', label: 'Destination', wrap: true }, { key: 'value', label: 'Amount', numeric: true }]} rows={preview ? preview.buyback : view.buyback} />
        </Panel>
      </div>

      <div className="row c2">
        <Panel index="03" icon="coins" title="Complete supply" right={<span className="more">Falls with every burn</span>}>
          <p className="lead">Minted supply plus commitments not yet minted, against the effective maximum that falls with every burn and is never restored.</p>
          <Table caption="Supply" empty="The supply has not been read yet." columns={[{ key: 'label', label: 'Supply' }, { key: 'value', label: pot, numeric: true }, { key: 'meter', label: 'Of the maximum', width: 140 }]} rows={view.supply ? [
            { label: 'Total supply · minted, less burned', value: strip(view.supply.total, pot), meter: <Meter fraction={meters.supplyOfMax} className="inline" /> },
            { label: 'Committed, not minted', value: <span className="muted">{strip(view.supply.committed, pot)}</span>, meter: <Meter fraction={0} className="inline" /> },
            { label: 'Complete supply', value: strip(view.supply.complete, pot), meter: <Meter fraction={meters.supplyOfMax} className="inline" /> },
            { label: 'Maximum supply, effective', value: strip(view.supply.max, pot), meter: <span className="mono" style={{ fontSize: 12, color: 'var(--text-3)' }}>100%</span> },
          ] : []} />
        </Panel>
        <Panel index="04" icon="ledger" title={view.monthly ? `Monthly reward commitments · ${view.monthly.month}` : 'Monthly reward commitments'} right={<span className="more">Cap · 2% of month-start supply</span>}>
          <p className="lead">Commitments of the current month against the cap of two percent of the month-start complete supply; each bucket against its own budget.</p>
          <Table caption="Budget buckets" empty="No bucket budget has been read yet." columns={[{ key: 'name', label: 'Bucket' }, { key: 'budget', label: 'Budget', numeric: true }, { key: 'committed', label: 'Committed', numeric: true }, { key: 'meter', label: 'Used', width: 120 }]} rows={view.buckets.map(bucket => ({ name: bucket.name as string, budget: strip(bucket.budget, pot), committed: strip(bucket.committed, pot), meter: <Meter fraction={meters.buckets.find(item => item.name === bucket.name)?.used ?? 0} className="inline" /> })).concat(view.monthly ? [{ name: 'Monthly cap', budget: strip(view.monthly.cap, pot), committed: strip(view.monthly.committed, pot), meter: <Meter fraction={meters.monthlyUsed} className="inline" /> }] : [])} />
        </Panel>
      </div>

      <div className="row c1">
        <Panel index="05" icon="ledger" title="Operating ledger" right={<span className="more">F_available per epoch and its split</span>}>
          <p className="lead">{view.ledger.note}</p>
          <p className="legend"><b>C</b> contributions · <b>R</b> realized strategy income · <b>H</b> retained earnings · <b>O</b> approved operating costs · <b>L_loss</b> unrecovered losses · <b>Q_buffer</b> reserve top-up · <b>F_new</b> this epoch&apos;s surplus · <b>F_available</b> what the policy splits · <b>F_retained</b> · <b>F_buyback</b> · <b>F_pol</b> · <b>F_growth</b> · <b>F_partner</b> the five budgets · <b>Unallocated</b> carried, not distributed</p>
          <Table caption="F_available ledger" empty="No epoch has been recorded yet." columns={[
            { key: 'epoch', label: 'Epoch' }, { key: 'contributions', label: 'C', numeric: true }, { key: 'realized', label: 'R', numeric: true },
            { key: 'costs', label: 'O', numeric: true }, { key: 'unrecoveredLoss', label: 'L_loss', numeric: true }, { key: 'reserveTopUp', label: 'Q_buffer', numeric: true },
            { key: 'approvedRetained', label: 'H', numeric: true }, { key: 'fNew', label: 'F_new', numeric: true }, { key: 'fAvailable', label: 'F_available', numeric: true },
            { key: 'retained', label: 'F_retained', numeric: true }, { key: 'buyback', label: 'F_buyback', numeric: true }, { key: 'pol', label: 'F_pol', numeric: true },
            { key: 'growth', label: 'F_growth', numeric: true }, { key: 'partner', label: 'F_partner', numeric: true }, { key: 'unallocated', label: 'Unallocated', numeric: true },
          ]} rows={view.ledger.rows.map(row => ({ ...row, epoch: <span className="name">{row.epoch}</span> }))} />
        </Panel>
      </div>

      <div className="row c1">
        <Panel index="06" icon="seat" title="Seats · every counter, now and at the cap" right={<span className="tag muted">{preview ? 'Stage 2 and 3 · preview' : 'Stage 2'}</span>}>
          <p className="lead">The six seat counters the platform publishes, one seat&apos;s share of the seats active now and at the cap, the principal returned so far and the maturity curve.</p>
          <StatGrid columns={3} items={(preview ? preview.seats : view.seats).counters} />
          <div className="kv" style={{ marginTop: 14 }}><span>One seat&apos;s share · of the seats active now / at the cap{(preview ? preview.seats : view.seats).cap === 'Not frozen' ? ' (not frozen yet)' : ` of ${(preview ? preview.seats : view.seats).cap}`}</span><b>{(preview ? preview.seats : view.seats).share.current} / {(preview ? preview.seats : view.seats).share.atCap}</b></div>
          <p className="foot" style={{ marginTop: 6 }}>{(preview ? preview.seats : view.seats).note}</p>
          <div style={{ marginTop: 18 }}>{preview
            ? <StatGrid items={preview.stats.map(item => ({ label: item.label, value: strip(item.value, pot), unit: item.value.endsWith(pot) ? pot : undefined, note: item.note }))} />
            : <StatGrid columns={3} items={[
              { label: 'Unclaimed sale', value: strip(view.unclaimedSale.value, pot), unit: pot, note: view.unclaimedSale.note },
              { label: 'Principal withdrawn', value: strip(view.principalWithdrawn, pot), unit: pot, note: view.principalWithdrawnNote },
              { label: 'Seats maturing', value: view.maturing.value, note: view.maturing.note },
            ]} />}</div>
          {preview ? <div className="row c2" style={{ marginTop: 18 }}>
            <div><div className="viz-scroll"><StepLine steps={[{ epoch: SIMULATED_TREASURY.maturityEpoch, value: SIMULATED_TREASURY.lockedSeats, label: `Epoch ${SIMULATED_TREASURY.maturityEpoch} · ${SIMULATED_TREASURY.lockedSeats.toLocaleString('en-US')} seats mature together` }]} maxEpoch={12} ariaLabel={`Seats maturing: none until epoch ${SIMULATED_TREASURY.maturityEpoch}, then ${SIMULATED_TREASURY.lockedSeats} together`} topLabel={`${SIMULATED_TREASURY.lockedSeats.toLocaleString('en-US')} seats · ${(SIMULATED_TREASURY.lockedSeats * SIMULATED_TREASURY.potPerSeat).toLocaleString('en-US')} ${pot}`} /></div><p className="viz-caption">{preview.unlockNote}</p></div>
            <Table caption="Unlock curve" empty="" columns={[{ key: 'epoch', label: 'Epoch' }, { key: 'seats', label: 'Seats maturing', numeric: true }, { key: 'pot', label: 'Principal unlockable', numeric: true }, { key: 'share', label: 'Against the pool', numeric: true }]} rows={preview.unlocks} />
          </div> : view.unlocks.note !== view.maturing.note && <p className="foot">{view.unlocks.note}</p>}
        </Panel>
      </div>
    </>}
    <Disclosures items={view.disclosures} />
  </PlatformShell>;
}
