'use client';

import Image from 'next/image';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { LocalViewController, browserLocalTransport, type LocalViewState } from '@/adapters/client/local-view-controller';
import { atomsToDecimal } from '@/modules/foundation/money';
import './view.css';

const roundLabels = { 'not-open': 'Not open', open: 'Open', closed: 'Closed' };
const txLabels = { 'awaiting-confirmation': 'Awaiting simulation confirmation', approved: 'Approved, awaiting execution', rejected: 'Rejected', confirmed: 'Participation confirmed', failed: 'Simulation failed' };
type ScreenProps = {
  state: LocalViewState; controller: LocalViewController; accessCode: string;
  setAccessCode: (code: string) => void; connect: (event: FormEvent) => void;
  lookup: (event: FormEvent<HTMLFormElement>) => void;
};
function QueryStatus({ result, connected, label }: {
  result: LocalViewState['round'] | LocalViewState['leaderboard'] | LocalViewState['entries'] | LocalViewState['transaction'];
  connected: boolean; label: string;
}) {
  if (!connected) return <p className="lv-note">Connect a read-only session to view {label}.</p>;
  if (result.phase === 'loading') return <p className="lv-note" role="status">Loading {label}…</p>;
  if (result.message) return <p className="lv-alert" role="alert">{result.message}</p>;
  return null;
}

/** Presentation only: the existing query controller owns all accepted data and race handling. */
export function LocalV8Screen({ state, controller, accessCode, setAccessCode, connect, lookup }: ScreenProps) {
  const connected = state.status === 'connected', session = state.session;
  const busy = ['checking', 'connecting', 'disconnecting'].includes(state.status);
  const round = connected ? state.round.value : null, board = connected ? state.leaderboard.value : null;
  const entries = connected ? state.entries.value : null, transaction = connected ? state.transaction.value : null;
  // A validated complete board, not the currently visible ticket page, supplies the own-ticket total.
  const ownTickets = board ? board.items.find(row => row.accountId === state.accountId)?.ticketCount ?? '0' : null;
  const amount = (atoms: string) => session ? atomsToDecimal(atoms, session.asset.decimals) + ' ' + session.asset.symbol : '';
  return <div className="local-v8" lang="en">
    <a className="lv-skip" href="#v8-content">Skip to simulation content</a>
    <header className="lv-header">
      <a className="lv-brand" href="#v8-content" aria-label="Playpot local simulation home">
        <Image src="/playpot/brand-icon.png" width={157} height={160} alt="" unoptimized />
        <Image src="/playpot/brand-wordmark.png" width={431} height={116} alt="Playpot" unoptimized />
      </a>
      <nav aria-label="Local simulation navigation"><a href="#v8-round">Current round</a><a href="#v8-tickets">My tickets</a><a href="#v8-board">Leaderboard</a></nav>
      <span className="lv-mode">Local simulation · Simulated assets</span>
    </header>
    <main id="v8-content" className="lv-main" tabIndex={-1}>
      <div className="lv-context"><span>V8 / LOCAL SIMULATION</span><p>Local records and simulated assets. This stage tests participation only, without a wallet or testnet connection.</p></div>
      <section className="lv-hero" id="v8-round" aria-labelledby="v8-title" aria-busy={state.round.phase === 'loading'}>
        <div className="lv-hero-copy">
          <p className="lv-eyebrow">A LITTLE TICKET. A CLEARER PICTURE.</p>
          <h1>One ticket.<br /><em>See every step.</em></h1>
          <p className="lv-amount-label">Round participation total <span>Unsettled</span></p>
          <div className="lv-pool"><strong data-testid="participation-amount">{round ? atomsToDecimal(round.round.participationAmountAtoms, round.round.asset.decimals) : '—'}</strong><span>{round?.round.asset.symbol ?? 'Simulated assets'}</span></div>
          <p className="lv-note">The participation total is unsettled, not a claimable prize.</p>
          <QueryStatus result={state.round} connected={connected} label="round" />
          {round && <div className="lv-round-meta"><span className="lv-tag">{roundLabels[round.round.status]}</span><p>{round.round.ref.roundId}<small>Rules {round.round.ref.ruleVersion}</small></p></div>}
        </div>
        <Image src="/playpot/hero-drum-refined.png" width={1182} height={1330} alt="Playpot draw drum with green and cream tickets, used only as a brand illustration" className="lv-hero-art" unoptimized priority />
      </section>

      <section className="lv-session" aria-label="Connection and purchase access">
        {state.notice && <p className="lv-alert" role="alert">{state.notice}</p>}
        {!connected ? <div className="lv-connect">
          <div><p className="lv-eyebrow">01 / CONNECT TO LOCAL RECORDS</p><h2 id="v8-session-title">Connect to your test records</h2><p>Use the read-only access code generated locally. This is not a wallet login and does not grant purchase access.</p></div>
          <form onSubmit={connect}><label htmlFor="v8-code">Local read-only access code</label><div className="lv-code-row"><input id="v8-code" type="password" autoComplete="off" spellCheck={false} maxLength={64} value={accessCode} onChange={e => setAccessCode(e.target.value)} disabled={busy} required /><button className="lv-button" disabled={busy || !accessCode.trim()} type="submit">{state.status === 'checking' ? 'Checking connection…' : state.status === 'connecting' ? 'Connecting…' : state.status === 'disconnecting' ? 'Disconnecting…' : 'Connect read-only session'}</button></div>
            {state.notice?.startsWith('Disconnection') && <button type="button" className="lv-link-button" onClick={() => void controller.disconnect()}>Try disconnecting again</button>}
          </form>
        </div> : <div className="lv-toolbar">
          <div className="lv-account"><label id="v8-session-title" htmlFor="v8-account">View account</label><select id="v8-account" value={state.accountId} onChange={e => controller.selectAccount(e.target.value)}>{session!.accounts.map(account => <option key={account.accountId} value={account.accountId}>{account.accountId}</option>)}</select></div>
          <div><span className="lv-eyebrow">Current scenario</span><strong>{session!.scope.scenarioId}</strong></div>
          <button className="lv-button" onClick={() => controller.refresh()}>Refresh all queries</button>
          <button className="lv-button secondary" onClick={() => void controller.disconnect()}>Disconnect read-only session</button>
        </div>}
        <div className="lv-purchase-link"><div><h3>Ready to join this round?</h3><p>Purchases need separate authorization. Review and explicitly confirm the amount on the purchase page. Check that both pages use the same scenario, round and account.</p></div><a className="lv-button" href="/local-buy" target="_blank" rel="noopener noreferrer">Open purchase page <span aria-hidden="true">↗</span><span className="lv-sr-only"> (new tab)</span></a></div>
        <p className="lv-note lv-separation">Disconnecting read-only access does not end purchase access. End the purchase session on its own page. This page never syncs or retries purchases automatically.</p>
      </section>

      <section className="lv-stat-band" aria-label="Round record summary">
        <div><strong data-testid="round-tickets">{round?.round.totalTickets ?? '—'}</strong><span>Valid round tickets</span></div>
        <div><strong>{round?.round.participantCount ?? '—'}</strong><span>Participating accounts</span></div>
        <div><strong>{round?.round.successfulPurchases ?? '—'}</strong><span>Confirmed purchases</span></div>
      </section>
      {round && <div className="lv-sync-note"><p className={round.freshness.state === 'behind' ? 'lv-alert' : 'lv-note'}>{round.freshness.state === 'behind' ? 'Round not synced: showing the last synced round state.' : 'The round snapshot matched the source when read.'}</p><p className="lv-note">Simulation clock: {round.checkpoint.observedAtMs} ms · Round closes at: {round.round.closesAtMs} ms. Development tools advance the simulation clock; it does not count down with computer time.</p></div>}

      <div className="lv-board-grid">
        <section id="v8-board" className="lv-board" aria-labelledby="v8-board-title" aria-busy={state.leaderboard.phase === 'loading'}>
          <div className="lv-section-title"><div><p className="lv-eyebrow">ROUND PARTICIPATION</p><h2 id="v8-board-title">Round test leaderboard</h2></div><button className="lv-link-button" disabled={!connected} onClick={() => void controller.readLeaderboard()}>Refresh leaderboard ↻</button></div>
          <p className="lv-note">Sorted by valid tickets, with equal ranks for ties; zero-ticket accounts are excluded. Rank does not affect draw chances or represent a draw result.</p>
          <QueryStatus result={state.leaderboard} connected={connected} label="leaderboard" />
          {board && <><p className={board.round.freshness.state === 'behind' ? 'lv-alert' : 'lv-note'}>{board.round.freshness.state === 'behind' ? 'Leaderboard not synced: ranks use the last synced valid tickets.' : 'The leaderboard snapshot matched the source when read.'}</p>
            {board.items.length ? <table className="lv-board-table"><caption>{board.round.round.ref.roundId} · Synced {board.round.round.totalTickets} tickets</caption><thead><tr><th scope="col">Rank</th><th scope="col">Simulated account ID</th><th scope="col">Valid tickets</th></tr></thead><tbody>{board.items.map(row => <tr key={row.accountId}><td>{row.rank}</td><th scope="row">{row.accountId}{row.accountId === state.accountId && <span className="lv-you">Current</span>}</th><td>{row.ticketCount}</td></tr>)}</tbody></table> : <div className="lv-empty"><h3>No ranked accounts yet</h3><p>This synced record contains no valid tickets for this round.</p></div>}
          </>}
        </section>
        <aside className="lv-own-ticket" aria-labelledby="v8-own-title" aria-busy={state.leaderboard.phase === 'loading'}><span className="lv-eyebrow">YOUR ROUND / ROUND RECORDS</span><h2 id="v8-own-title">My valid tickets</h2><strong data-testid="own-tickets">{ownTickets ?? '—'}</strong><p>{connected ? state.accountId : 'No test account connected'}</p><hr /><p>Total from the same complete synced snapshot as the leaderboard, not just the current ticket page.</p>{board?.round.freshness.state === 'behind' && <p className="lv-own-warning">Not synced: the latest participation records are not included.</p>}<a href="#v8-tickets" className="lv-link-button">View my tickets ↓</a></aside>
      </div>
      <p className="lv-note lv-sync-note">Round, leaderboard and ticket queries are independent and may reflect different sync points. Manual refresh does not trigger background sync. Explicitly sync with local development tools, then refresh the relevant query.</p>

      <div className="lv-detail-grid">
        <section id="v8-tickets" className="lv-card" aria-labelledby="v8-tickets-title" aria-busy={state.entries.phase === 'loading'}>
          <div className="lv-section-title"><div><p className="lv-eyebrow">YOUR TICKETS</p><h2 id="v8-tickets-title">My tickets</h2></div><button className="lv-link-button" disabled={!connected} onClick={() => void controller.readEntries()}>Refresh tickets ↻</button></div>
          <QueryStatus result={state.entries} connected={connected} label="tickets" />
          {entries && <><p className="lv-note">{state.accountId} · Total {entries.page.total} confirmed purchases · Fixed pagination snapshot</p>{entries.snapshot.syncAtCapture.state === 'behind' && <p className="lv-alert">Tickets not synced: this snapshot excludes the latest participation records.</p>}
            {entries.items.length ? <ul className="lv-ticket-list">{entries.items.map(row => <li key={row.eventId}><div><span className="lv-eyebrow">Ticket range</span><strong>{row.firstTicket} — {row.lastTicket}</strong><p>{row.ticketCount} tickets · {amount(row.amountAtoms)}</p></div><button className="lv-link-button" onClick={() => void controller.readTransaction(row.transactionId)} aria-label={'View transaction for tickets ' + row.firstTicket + ' to ' + row.lastTicket}>View transaction →</button></li>)}</ul> : <div className="lv-empty"><h3>No valid tickets yet</h3><p>This query snapshot contains no confirmed purchases for the current account.</p></div>}
            <div className="lv-pagination"><span>{entries.page.total ? entries.page.offset + 1 : 0}–{entries.page.offset + entries.items.length} / {entries.page.total} records</span><button className="lv-button secondary" disabled={!entries.page.nextCursor} onClick={() => void controller.readEntries(true)}>Next page →</button></div>
            <p className="lv-note">Pagination keeps the initial query snapshot. Refreshing tickets starts a new query from the first page.</p>
          </>}
        </section>
        <section className="lv-card" aria-labelledby="v8-transaction-title" aria-busy={state.transaction.phase === 'loading'}>
          <p className="lv-eyebrow">TRANSACTION STATUS</p><h2 id="v8-transaction-title">Transaction status</h2>
          {connected && <form className="lv-lookup" key={state.accountId} onSubmit={lookup}><label htmlFor="v8-transaction-id">Transaction ID for the current account</label><input id="v8-transaction-id" name="transactionId" maxLength={128} autoComplete="off" spellCheck={false} required /><button className="lv-button secondary" type="submit">Look up transaction</button></form>}
          <QueryStatus result={state.transaction} connected={connected} label="transaction" />
          {connected && state.transaction.phase === 'idle' && <p className="lv-note">Select View transaction on a ticket, or enter a local transaction ID.</p>}
          {transaction && <div className="lv-transaction"><span className="lv-tag">{txLabels[transaction.transaction.status]}</span><dl><dt>Account</dt><dd>{transaction.viewer.accountId}</dd><dt>Tickets</dt><dd>{transaction.transaction.ticketCount}</dd><dt>Requested amount</dt><dd>{amount(transaction.transaction.amountAtoms)}</dd><dt>Ticket sync</dt><dd>{transaction.recordSync.state === 'synced' ? 'Synced' : transaction.recordSync.state === 'not-synced' ? 'Not synced; participation confirmed' : 'Not applicable; no confirmed tickets yet'}</dd></dl><p>{transaction.transaction.ref.id}</p></div>}
          <p className="lv-note">A failed query does not mean a failed purchase. Look up the original transaction on the purchase page; do not buy again on that basis.</p>
        </section>
      </div>

      <section className="lv-future" aria-labelledby="v8-future-title"><div><p className="lv-eyebrow">NEXT STAGE</p><h2 id="v8-future-title">After participation,<br />more to come.</h2><p>These features are planned for later and are not part of this delivery.</p></div><article><span className="lv-tag muted">Not implemented</span><h3>Cash prize</h3><p>Draw, settlement and delivery are not connected yet. No simulated winner or claimable amount is displayed here.</p></article><article><span className="lv-tag muted">Not implemented</span><h3>PLAY rewards</h3><p>Reward rules still need agreement; calculation and delivery are not connected. No reward amount is promised here.</p></article></section>
      <footer className="lv-footer"><strong>LOCAL ONLY</strong><p>Independent V8 simulation · Original Demo preserved · No public access or deployment<br />Account IDs, tickets and amounts come from the local scenario. This page never resets records.</p><a href="/local-sim" target="_blank" rel="noopener noreferrer">Open original read-only page ↗<span className="lv-sr-only"> (new tab)</span></a></footer>
    </main>
  </div>;
}

export default function LocalV8View() {
  const [controller] = useState(() => new LocalViewController(browserLocalTransport));
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const [accessCode, setAccessCode] = useState('');
  useEffect(() => { controller.start(); return () => controller.stop(); }, [controller]);
  function connect(event: FormEvent) { event.preventDefault(); const code = accessCode.trim(); setAccessCode(''); void controller.connect(code); }
  function lookup(event: FormEvent<HTMLFormElement>) { event.preventDefault(); void controller.readTransaction(String(new FormData(event.currentTarget).get('transactionId') ?? '').trim()); }
  return <LocalV8Screen state={state} controller={controller} accessCode={accessCode} setAccessCode={setAccessCode} connect={connect} lookup={lookup} />;
}
