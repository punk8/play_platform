import type { Metadata } from 'next';
import { Meter } from '@/components/platform/charts';
import { Disclosures, Fact, PageHead, Panel, StateNotice, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { BondPanel } from '@/components/platform/bond-panel';
import { site } from '@/lib/config';
import { stage5Config } from '@/lib/platform/config';
import { chainErrorLine, formatAtoms } from '@/lib/platform/format';
import { bondView, readBondState, type BondState } from '@/lib/platform/stage5';
import { disclosuresFor } from '@/lib/platform/view';

export const metadata: Metadata = {
  title: 'Playpot — Bond',
  description: 'Bond programs, the quote each is priced from, the capacity left and how a commitment vests; opens with stage 5.',
};

export const dynamic = 'force-dynamic';

/** How a bond works, with the token symbol from configuration. */
const how = (pot: string): readonly Readonly<{ label: string; text: string }>[] => [
  { label: 'One entry', text: `Every new ${pot} comes through the issuance controller. A bond is the only thing that asks it for more, and a Seat can never route around it.` },
  { label: 'One transaction', text: 'The asset lands, the commitment is reserved and the position is created together. If any of the three is refused, none of them happened.' },
  { label: 'Three checks', text: `Backing per ${pot} after the commitment must clear the guard, the complete supply must stay under the effective maximum, and the month has its own allowance.` },
  { label: 'A commitment is not a balance', text: 'A bond delivers nothing until it vests. Until then the supply is promised, not minted, and it is not Seat principal.' },
  { label: 'The guard only goes up', text: 'There is no function that lowers it. It cannot be dropped to make a raise fit.' },
];

const bps = (value: number) => `${(value / 100).toFixed(2)}%`;
/** A duration in the largest unit that reads well: minutes, hours, then days. */
const days = (seconds: number) => {
  const amount = (value: number, name: string, digits: number) => `${value.toFixed(digits)} ${name}${value === 1 ? '' : 's'}`;
  if (seconds < 3_600) return amount(Math.max(1, Math.round(seconds / 60)), 'minute', 0);
  if (seconds < 86_400) return amount(seconds / 3_600, 'hour', seconds % 3_600 === 0 ? 0 : 1);
  return amount(seconds / 86_400, 'day', seconds % 86_400 === 0 ? 0 : 1);
};
const when = (seconds: number) => `${new Date(seconds * 1_000).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
/** POT amounts on chain carry 18 decimals; the guard is settlement-asset atoms per whole POT (P3-NAV-CONTRACT). */
const POT_DECIMALS = 18;
const unitSymbol = () => process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U';
const unitDecimals = () => { const value = Number(process.env.NEXT_PUBLIC_UNIT_DECIMALS || 6); return Number.isSafeInteger(value) && value >= 0 && value <= 36 ? value : 6; };

/**
 * Bonds. Stage 5 needs real market depth, a valid NAV and thirty days of price history before it can open —
 * none of which exist — so the ordinary state of this page is **not open**, and it says why rather than
 * rendering an empty table that reads like a live market with nothing in it.
 */
export default async function BondPage() {
  const config = stage5Config();
  let state: BondState | null = null;
  let error: string | undefined;
  if (config !== null) {
    try {
      state = await readBondState(config);
    } catch (cause) {
      console.error('bond read failed', cause instanceof Error ? cause.message : cause);
      error = `The chain could not be read (${chainErrorLine(cause)}), so this page shows no figures rather than stale ones.`;
    }
  }
  const view = bondView(config, state, error);
  const pot = site.tokens.pot;

  return <PlatformShell current="/bond">
    <PageHead
      title="Bond"
      facts={view.state === 'ready' ? <Fact dot="live">Block {view.bond.blockNumber.toLocaleString('en-US')}</Fact> : <Fact>Stage 5</Fact>}
    />

    {view.state !== 'ready'
      ? <StateNotice state={view.state === 'not-open' ? 'unconfigured' : 'error'} label={view.state === 'not-open' ? 'Not open · stage 5' : 'Chain unavailable'} message={view.message} />
      : <>
        {/* One panel per row: the two tables have six and seven columns, which a half-width panel cuts at laptop widths. */}
        <div className="row c1">
          <Panel index="01" icon="coins" title="Programs" right={view.bond.sellingPaused ? <span className="tag muted">Selling paused</span> : null}>
            <p className="lead">What each program takes, what it is priced from, and what is left of it. A program that is closed keeps vesting what it already sold.</p>
            <Table
              caption="Bond programs"
              empty="No program has been opened."
              columns={[
                { key: 'program', label: 'Program' },
                { key: 'discount', label: 'Discount', numeric: true },
                { key: 'vesting', label: 'Vesting', numeric: true },
                { key: 'quote', label: 'Quote', wrap: true },
                { key: 'left', label: `${pot} left`, numeric: true },
                { key: 'meter', label: 'Sold', width: 140 },
              ]}
              rows={view.bond.programs.map(program => ({
                program: `#${program.programId} · ${program.assetSymbol}`,
                discount: bps(program.discountBps),
                vesting: days(program.vestingSeconds),
                quote: program.quote === null
                  ? <span className="muted">No quote published</span>
                  : program.quote.expired
                    ? <span className="muted">Expired {when(program.quote.expiresAt)} · nothing can be bought at it</span>
                    : `Good until ${when(program.quote.expiresAt)} · observed ${days(program.quote.observationWindow)}`,
                left: program.closed ? <span className="muted">Closed</span> : formatAtoms(program.remaining, POT_DECIMALS, 0),
                meter: <Meter fraction={Number(program.capacity) === 0 ? 0 : Number(program.sold) / Number(program.capacity)} className="inline" />,
              }))}
            />
            {view.bond.truncated
              ? <p className="foot">More programs exist than this page read. It shows the first {view.bond.programs.length} rather than claiming to show them all.</p>
              : null}
          </Panel>

          <Panel index="02" icon="coins" title="Your positions">
            <p className="lead">What each of your bonds committed, what has vested so far and what can be claimed now. {pot} vests linearly, and anyone can push what has vested to its owner.</p>
            <BondPanel programs={view.bond.programs} now={view.bond.blockTimestamp} />
          </Panel>
        </div>
        <div className="row c1">
          <Panel index="03" icon="treasury" title="The guard" right={view.bond.issuingPaused ? <span className="tag muted">Issuing paused</span> : null}>
            <p className="lead">Backing per {pot} that no issuance may take the protocol below. It can be raised and there is no function that lowers it.</p>
            {/* Label and value pairs rather than a table: the rows are short facts, and on a phone a table would hide the values off to the side. */}
            <div className="defs">
              <div className="r"><span>b_guard · the floor on backing per {pot}</span><span className="v mono">{view.bond.guard === null ? 'Not initialised' : `${formatAtoms(view.bond.guard, unitDecimals(), unitDecimals())} ${unitSymbol()} per ${pot}`}</span></div>
              <div className="r"><span>New commitments</span><span className="v">{view.bond.issuingPaused ? 'Paused' : 'Open'}</span></div>
              <div className="r"><span>Vesting and claiming</span><span className="v">Never paused — a bond already bought is not a lever</span></div>
            </div>
            <p className="foot">A commitment that clears the guard can still lower backing per {pot}. Every one of them discloses the figure before and after, because a single floor is not the same as never diluting.</p>
          </Panel>
        </div>
      </>}

    <div className="row c1">
      <Panel index={view.state === 'ready' ? '04' : '01'} icon="kingdom" title="How a bond works">
        <div className="defs">{how(pot).map(row => <div className="r" key={row.label}><span>{row.label}</span><span className="v">{row.text}</span></div>)}</div>
      </Panel>
    </div>

    <Disclosures items={disclosuresFor(pot)} />
  </PlatformShell>;
}
