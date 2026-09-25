"use client";

import { useEffect, useRef, useState, type ReactNode, type FormEvent } from "react";
import Image from "next/image";
import { buyTickets, claimPrize, createDemo, DEMO_CONFIG, leaderboard, nextRound, periodStart, playerFor, renamePlayer, roundStats, settleRound, type DemoState, type Period, type Player, type View } from "@/lib/demo/model";
import { updateDemo, useDemo, useView } from "@/lib/demo/store";
import { selectStyle, useSiteStyle } from "@/lib/demo/appearance-store";
import { HomeVariants } from "./home-variants";
import { StyleSwitcher } from "./style-switcher";
import "./demo.css";
import "./variants.css";
import "./carnival.css";
import "./heritage.css";

// crypto.randomUUID is unavailable outside secure contexts (the shared preview uses plain HTTP).
function randomId() { if (typeof crypto.randomUUID === "function") return crypto.randomUUID(); return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join(""); }

const number = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const date = (n: number) => new Date(n).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const nav: { id: View; label: string }[] = [{ id: "home", label: "Home" }, { id: "play", label: "Daily draw" }, { id: "leaderboard", label: "Leaderboard" }, { id: "activity", label: "My activity" }];
type Modal = null | { type: "buy"; quantity: number; id: string } | { type: "rules" | "rename" | "reset" | "draw" | "drawing" | "result" };

function Arrow() { return <span className="arrow" aria-hidden="true">↗</span>; }
function Avatar({ player, small = false }: { player: Player; small?: boolean }) {
  return <span aria-hidden="true" className={`player-avatar ${player.color} ${small ? "small" : ""}`}>{player.name.slice(0, 2).toUpperCase()}</span>;
}
function Countdown({ until, now, settled = false }: { until: number; now: number; settled?: boolean }) {
  const seconds = Math.max(0, Math.floor((until - now) / 1000));
  const values = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (settled) return <div className="draw-finished">Round complete <span>View the result below</span></div>;
  if (!seconds) return <div className="draw-finished">Entries closed <span>Ready for a simulated draw</span></div>;
  return <div className="countdown" aria-label={`${values[0]} hours ${values[1]} minutes remaining`}>
    {values.map((value, index) => <div key={index}><strong>{String(value).padStart(2, "0")}</strong><span>{["HOURS", "MINUTES", "SECONDS"][index]}</span></div>)}
  </div>;
}
function ModalShell({ children, onClose, busy = false }: { children: ReactNode; onClose: () => void; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => dialog?.close(); }, []);
  return <dialog ref={ref} className="demo-modal" aria-labelledby="modal-title" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }} onClick={(e) => { if (e.target === ref.current && !busy) onClose(); }}>
    <div className="modal-content">{!busy && <button className="modal-close" aria-label="Close dialog" onClick={onClose}>×</button>}{children}</div>
  </dialog>;
}
function PlayerTable({ state, period, now, limit, search = "" }: { state: DemoState; period: Period; now: number; limit?: number; search?: string }) {
  const rows = leaderboard(state, period, now).filter((p) => `${p.name} ${p.wallet}`.toLowerCase().includes(search.toLowerCase())).slice(0, limit);
  return <div className="table-scroll"><table className="players-table"><thead><tr><th scope="col">RANK</th><th scope="col">PLAYER</th><th scope="col">PARTICIPATION</th><th scope="col">TICKETS</th></tr></thead><tbody>
    {rows.map((p) => <tr key={p.id} className={p.id === "you" ? "your-row" : ""}><td><span className={`rank rank-${p.rank}`}>{String(p.rank).padStart(2, "0")}</span></td><td><div className="player-cell"><Avatar player={p} /><span><strong>{p.name}{p.id === "you" && <em>You</em>}</strong><small>{p.wallet}</small></span></div></td><td><strong>{number(p.amount)}</strong> <span className="unit">U</span></td><td>{number(p.amount)}</td></tr>)}
    {!rows.length && <tr><td colSpan={4} className="empty-state">No players match “{search}”. Try another name.</td></tr>}
  </tbody></table></div>;
}
function HowItWorks() {
  return <section className="how-section" aria-labelledby="how-title"><div className="section-heading"><div><span className="eyebrow">A LITTLE PLAY GOES A LONG WAY</span><h2 id="how-title">Simple to join.<br />Something to look forward to.</h2></div><p>One round, one shared prize.<br />Here is how the experience works.</p></div>
    <div className="steps">{[
      ["01", "Make your entry", "Choose your tickets. Each 1 U gives you one entry into the current daily draw."],
      ["02", "Be part of the draw", "Your entries join the round. More tickets mean a larger share of the current chances."],
      ["03", "See what comes next", "Check the winner, follow your activity and explore PLAY rewards as the project develops."],
    ].map(([id, title, body]) => <article key={id}><span className="step-number">{id}</span><h3>{title}</h3><p>{body}</p></article>)}</div>
  </section>;
}

export default function DemoSite() {
  const { state, persistent } = useDemo();
  const style = useSiteStyle();
  const view = useView();
  const [now, setNow] = useState(0);
  const [period, setPeriod] = useState<Period>("daily");
  const [search, setSearch] = useState("");
  const [quantity, setQuantity] = useState("20");
  const [modal, setModal] = useState<Modal>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [nickname, setNickname] = useState("");
  const [activityFilter, setActivityFilter] = useState("all");
  const main = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialView = useRef(true);
  useEffect(() => { const interval = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(interval); }, []);
  useEffect(() => { if (initialView.current) { initialView.current = false; return; } main.current?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: "instant" }); }, [view]);
  useEffect(() => { if (!toast) return; const timeout = setTimeout(() => setToast(""), 5000); return () => clearTimeout(timeout); }, [toast]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  function openModal(next: Modal) { setError(""); setModal(next); }
  function transact(action: (s: DemoState) => DemoState, message: string) {
    try { updateDemo(action); setToast(message); setError(""); return true; }
    catch (err) { setError(err instanceof Error ? err.message : "Please try again."); return false; }
  }
  function go(view: View) { window.location.hash = view; }

  if (!state) return <div className="play402-site" data-style={style}><div className="site-width loading-screen"><div className="brand">PLAY<span>402</span></div><p>Opening your demo playground…</p></div></div>;
  const clock = now || state.entries[0]?.at || state.closesAt;
  const stats = roundStats(state);
  const yourPlayer = playerFor("you", state);
  const board = leaderboard(state, period, clock);
  const yourRank = board.find((p) => p.id === "you")!;
  const currentResult = state.results.find((r) => r.roundId === state.roundId);
  const q = Number(quantity);
  const isOpen = state.status === "open" && clock < state.closesAt;
  const validQuantity = quantity.trim() !== "" && Number.isInteger(q) && q >= 1 && q <= DEMO_CONFIG.maxTickets;
  const quantityError = !validQuantity ? "Enter a whole number from 1 to 1,000." : q > state.balance ? "Not enough demo credits. Choose fewer tickets." : "";
  const myEntries = state.entries.filter((e) => e.playerId === "you").sort((a, b) => b.at - a.at);

  function requestBuy(e: FormEvent) { e.preventDefault(); if (!quantityError && isOpen) openModal({ type: "buy", quantity: q, id: randomId() }); }
  function draw() {
    openModal({ type: "drawing" });
    timer.current = setTimeout(() => {
      const random = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
      if (transact((s) => settleRound(s, random, Date.now()), "The simulated draw is complete.")) setModal({ type: "result" });
      else setModal({ type: "draw" });
    }, 1600);
  }
  const periods = <div className="period-tabs" role="group" aria-label="Leaderboard period">{(["daily", "weekly", "all-time"] as Period[]).map((p) => <button key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>{p === "daily" ? "Daily" : p === "weekly" ? "Weekly" : "All-time"}</button>)}</div>;
  const roundCard = <div className="round-card"><div className="round-top"><span>ROUND {String(state.roundId).padStart(3, "0")}</span><span className="status"><i />{state.status === "settled" ? "Complete" : isOpen ? "Entries open" : "Entries closed"}</span></div><p className="prize-label">THE DAILY GRAND PRIZE</p><div className="prize-amount">{number(stats.prize)}<span>U</span></div><p className="prize-caption">One draw. One winner. A new possibility.</p><div className="round-divider" /><div className="countdown-label">{state.status === "settled" ? "THE RESULT IS IN" : "NEXT DRAW IN"}<span>SIMULATED</span></div><Countdown until={state.closesAt} now={clock} settled={state.status === "settled"} /><div className="round-bottom"><span><b>{number(stats.tickets)}</b> tickets</span><span><b>{stats.players}</b> players</span><span>1 U / ticket</span></div></div>;

  return <div className="play402-site" data-style={style}>
    <a className="skip-link" href="#main-content" onClick={(event) => { event.preventDefault(); main.current?.focus(); main.current?.scrollIntoView(); }}>Skip to content</a>
    <StyleSwitcher value={style} onChange={selectStyle} />
    <div className="demo-banner"><span className="demo-pill">DEMO</span><span>A playground, not a payment. All balances and results are simulated.</span><button onClick={() => openModal({ type: "rules" })}>About this demo <span aria-hidden="true">↗</span></button></div>
    <header className="site-header"><div className="site-width header-inner"><a className="brand" href="#home" aria-label="PLAY402 Home">{style === "heritage" ? <><Image className="heritage-logo" src="/Play402logo.png" alt="" width={72} height={72} unoptimized /><span className="heritage-wordmark">PLAY402</span></> : <>PLAY<span>402</span><small>PLAY. CONNECT. DISCOVER.</small></>}</a><nav aria-label="Main navigation">{nav.map((item) => <a key={item.id} href={`#${item.id}`} aria-current={view === item.id ? "page" : undefined}>{item.label}</a>)}</nav><button className="profile-button" onClick={() => go("activity")}><Avatar player={yourPlayer} small /><span>{state.nickname}<small>Demo profile</small></span></button></div></header>
    {!persistent && <div className="storage-warning" role="status">Browser storage is unavailable. This session works, but changes may not survive a refresh.</div>}
    <main ref={main} id="main-content" tabIndex={-1} className="site-main">
      {view === "home" && <>
        {style === "original" ? <>
        <section className="hero site-width"><div className="hero-copy"><span className="eyebrow"><i /> SMALL ENTRIES. SHARED POSSIBILITIES.</span><h1>A little play.<br />A <span>new possibility.</span></h1><p>A daily draw that brings people together.<br className="desktop-break" /> Join the round, find your people, and see what comes next.</p><div className="hero-actions"><a href="#play" className="button primary">Enter the daily draw <Arrow /></a><button className="text-link" onClick={() => openModal({ type: "rules" })}>How it works <span aria-hidden="true">→</span></button></div><div className="hero-note"><span className="mini-avatars">{["nova", "mint", "atlas"].map((id) => <Avatar key={id} player={playerFor(id, state)} small />)}</span><span>Make yourself part of the story.<small>Try it with free demo credits. No wallet needed.</small></span></div></div><div className="hero-prize">{roundCard}<div className="under-card"><span>DAILY PLAY, AT YOUR OWN PACE</span><span>↙</span></div></div></section>
        <div className="fact-strip"><div className="site-width facts"><div><strong>1 U</strong><span>One ticket. One entry.</span></div><div><strong>Every day</strong><span>A fresh round of possibilities.</span></div><div><strong>One winner</strong><span>Selected from the round&apos;s tickets.</span></div><div><strong>More than a draw</strong><span>A community in the making.</span></div></div></div>
        <section className="site-width community-section"><div className="section-heading"><div><span className="eyebrow">GOOD COMPANY. A LITTLE COMPETITION.</span><h2>Meet the players.</h2></div><a className="text-link" href="#leaderboard">Explore the leaderboard <Arrow /></a></div><div className="board-toolbar">{periods}<span className="subtle">Ranked by participation · Demo data</span></div><PlayerTable state={state} period={period} now={clock} limit={5} /><div className="board-foot"><span>It&apos;s a participation board, not a winners list.</span><a href="#leaderboard">Find your place <span aria-hidden="true">→</span></a></div></section>
        </> : <HomeVariants style={style} state={state} period={period} now={clock} onPeriodChange={setPeriod} onRules={() => openModal({ type: "rules" })} />}
        <div className="site-width"><HowItWorks /></div><section className="closing-cta"><div className="site-width"><span className="eyebrow">YOUR NEXT LITTLE ADVENTURE</span><h2>Today&apos;s round is waiting.</h2><a className="button primary" href="#play">Let&apos;s play <Arrow /></a><p>Simulated credits. Real interactions. No wallet required.</p></div></section>
      </>}
      {view === "play" && <div className="site-width interior"><div className="page-heading"><span className="eyebrow">MAKE TODAY A LITTLE DIFFERENT</span><h1>The daily draw<span>.</span></h1><p>Choose your entries. Join the moment.</p></div><div className="play-columns"><div>{roundCard}<div className="your-round"><h3>Your place in this round</h3><div><span><strong>{number(stats.yours)}</strong>Your tickets</span><span><strong>{stats.chance.toFixed(2)}%</strong>Current share of tickets</span></div><p>Your share changes as other players enter. It is not a guaranteed win.</p></div></div>
        <form className="entry-form" onSubmit={requestBuy}><div className="form-heading"><h2>Make your entry.</h2><span>1 ticket = 1 U</span></div><label htmlFor="ticket-count">How many tickets?</label><div className="quantity-control"><button type="button" aria-label="Remove one ticket" disabled={!isOpen || q <= 1} onClick={() => setQuantity(String(Math.max(1, (Number.isFinite(q) ? q : 1) - 1)))}>−</button><input id="ticket-count" inputMode="numeric" type="number" min="1" max="1000" step="1" value={quantity} disabled={!isOpen} aria-describedby="quantity-help" aria-invalid={!!quantityError} onChange={(e) => setQuantity(e.target.value)} /><button type="button" aria-label="Add one ticket" disabled={!isOpen || q >= 1000} onClick={() => setQuantity(String(Math.min(1000, (Number.isFinite(q) ? q : 0) + 1)))}>+</button></div><div className="ticket-presets">{[1, 10, 20, 50, 100].map((value) => <button type="button" key={value} aria-pressed={q === value} disabled={!isOpen} onClick={() => setQuantity(String(value))}>{value}</button>)}</div><p id="quantity-help" className={quantityError ? "field-error" : "field-help"}>{quantityError || "Choose a preset or enter your own amount."}</p><div className="order-summary"><div><span>Demo balance</span><strong>{number(state.balance)} U</strong></div><div><span>{validQuantity ? number(q) : "—"} tickets × 1 U</span><strong>{validQuantity ? number(q) : "—"} U</strong></div><div className="order-total"><span>Total demo entry</span><strong>{validQuantity ? number(q) : "—"} <small>U</small></strong></div></div><button className="button primary full" type="submit" disabled={!!quantityError || !isOpen}>{isOpen ? "Review demo entry" : "This round is closed"}<Arrow /></button><p className="form-note">Only demo credits are used. No payment or wallet signature.</p><div className="reward-note"><span className="label-tag">PLAY REWARDS</span><p>Reward calculation is still being confirmed. This demo does not promise tokens per entry.</p></div></form></div>
        {currentResult && <div className="result-banner"><Avatar player={playerFor(currentResult.winnerId, state)} /><div><span className="eyebrow">SIMULATED RESULT · ROUND {state.roundId}</span><h3>{playerFor(currentResult.winnerId, state).name} won {number(currentResult.prize)} U</h3></div><button className="button secondary" onClick={() => openModal({ type: "result" })}>View result <Arrow /></button></div>}
        <details className="demo-controls"><summary>Demo controls <span>Test the full journey without waiting a day</span></summary><div><p>These controls affect only this browser&apos;s simulation. A real draw will require the agreed on-chain randomness and settlement system.</p><div className="control-actions">{state.status === "open" ? <button className="button secondary" onClick={() => openModal({ type: "draw" })}>Preview a draw</button> : <button className="button secondary" onClick={() => transact((s) => nextRound(s, Date.now()), "A fresh demo round is open. Previous entries and results are preserved.")}>Start next demo round</button>}<button className="text-link" onClick={() => openModal({ type: "reset" })}>Reset demo</button></div></div></details><div className="section-heading compact"><h2>Recently drawn.</h2><span className="subtle">Illustrative history + your demo results</span></div><div className="recent-results">{state.results.slice(0, 3).map((result) => <article key={result.roundId}><span className="eyebrow">ROUND {result.roundId} · {date(result.at)}</span><div><Avatar player={playerFor(result.winnerId, state)} /><h3>{playerFor(result.winnerId, state).name}</h3></div><strong>{number(result.prize)} <small>U</small></strong><span className="subtle">Simulated grand prize</span></article>)}</div></div>}
      {view === "leaderboard" && <div className="site-width interior"><div className="page-heading"><span className="eyebrow">THE PEOPLE BEHIND THE PLAY</span><h1>A little friendly<br />competition<span>.</span></h1><p>Your name. Your participation. Your place in the community.</p></div><div className="leader-summary"><div><Avatar player={yourPlayer} /><span><small>YOUR {period === "all-time" ? "ALL-TIME" : period.toUpperCase()} RANK</small><strong>#{yourRank.rank}</strong></span></div><div><small>YOUR PARTICIPATION</small><strong>{number(yourRank.amount)} <span>U</span></strong></div><p>Participation earns a place on the board.<br />It does not decide the daily winner.</p><a className="button secondary" href="#play">Join the round <Arrow /></a></div><div className="board-toolbar">{periods}<label className="search-field"><span className="sr-only">Search players</span><input type="search" placeholder="Search players…" value={search} onChange={(e) => setSearch(e.target.value)} /></label></div><div className="board-meta"><span>{period === "all-time" ? "All demo participation" : `${date(periodStart(period, clock))} — ${date(clock)} · UTC${period === "weekly" ? " · Monday–Sunday" : ""}`}</span><span>{board.length} demo players</span></div><PlayerTable state={state} period={period} now={clock} search={search} /><div className="board-foot"><span>Demo ranking: participation amount, then player ID for ties. Production rules are not final.</span><button className="text-link" onClick={() => openModal({ type: "rules" })}>About the rankings ↗</button></div></div>}
      {view === "activity" && <div className="site-width interior"><div className="page-heading activity-heading"><div><span className="eyebrow">EVERY ENTRY HAS A STORY</span><h1>Your little<br />adventures<span>.</span></h1><p>All your demo entries, results and rewards in one place.</p></div><div className="identity"><Avatar player={yourPlayer} /><h3>{state.nickname}</h3><p>{yourPlayer.wallet}</p><button className="text-link" onClick={() => { setNickname(state.nickname); openModal({ type: "rename" }); }}>Edit display name ↗</button><small>Fictional profile · No wallet connected</small></div></div><div className="activity-stats"><div><span>Available demo credits</span><strong>{number(state.balance)} <small>U</small></strong></div><div><span>Entries this round</span><strong>{number(stats.yours)} <small>tickets</small></strong></div><div><span>Total participation</span><strong>{number(myEntries.reduce((sum, e) => sum + e.tickets, 0))} <small>U</small></strong></div></div><section className="sample-reward"><div><span className="label-tag">CLAIM FLOW PREVIEW</span><h3>{state.sampleRewardClaimed ? "Sample reward claimed." : "A little something to try."}</h3><p>10 demo PLAY · An illustrative reward to test claiming, not calculated from your entries.</p></div><button className="button secondary" disabled={state.sampleRewardClaimed} onClick={() => transact((s) => ({ ...s, sampleRewardClaimed: true }), "10 sample PLAY marked as claimed. No tokens were transferred.")}>{state.sampleRewardClaimed ? "Claimed · 10 demo PLAY" : "Claim sample reward"}</button></section>
        {state.results.filter((r) => r.winnerId === "you").map((r) => <section className="sample-reward" key={r.roundId}><div><span className="label-tag">SIMULATED WIN · ROUND {r.roundId}</span><h3>{number(r.prize)} U demo prize</h3><p>{r.claimed ? "Added to your local demo balance." : "Claim this simulated prize to add it to your demo balance."}</p></div><button className="button secondary" disabled={r.claimed} onClick={() => transact((s) => claimPrize(s, r.roundId), "Demo prize added to your local balance.")}>{r.claimed ? "Claimed" : "Claim demo prize"}</button></section>)}
        <div className="section-heading compact"><h2>Your participation.</h2><label className="activity-select"><span className="sr-only">Filter activity</span><select value={activityFilter} onChange={(e) => setActivityFilter(e.target.value)}><option value="all">All rounds</option><option value="current">Current round</option><option value="previous">Previous rounds</option></select></label></div><div className="table-scroll"><table className="activity-table"><thead><tr><th>ROUND / DATE</th><th>ENTRY</th><th>AMOUNT</th><th>STATE</th></tr></thead><tbody>{myEntries.filter((e) => activityFilter === "all" || (activityFilter === "current" ? e.roundId === state.roundId : e.roundId !== state.roundId)).map((entry) => <tr key={entry.id}><td><strong>Round {String(entry.roundId).padStart(3, "0")}</strong><small>{date(entry.at)} · {new Date(entry.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC</small></td><td>{entry.tickets} tickets<small>{entry.id.startsWith("seed") ? "Sample history" : "Demo entry"}</small></td><td>{number(entry.tickets)} U</td><td><span className="entry-status">{entry.roundId === state.roundId && state.status === "open" ? "In the draw" : "Completed"}</span></td></tr>)}</tbody></table>{!myEntries.filter((e) => activityFilter === "all" || (activityFilter === "current" ? e.roundId === state.roundId : e.roundId !== state.roundId)).length && <div className="empty-state"><h3>No entries here yet.</h3><p>Your next little adventure starts with a ticket.</p><a href="#play" className="text-link">Enter the daily draw →</a></div>}</div><p className="local-note">Saved on this browser only. Seeded history is illustrative; no funds or tokens have moved. <button className="text-link" onClick={() => openModal({ type: "reset" })}>Reset demo</button></p></div>}
    </main>
    <footer className="site-footer"><div className="site-width"><div className="footer-top"><div><a className="brand" href="#home">PLAY<span>402</span></a><p>A little play. A new possibility.</p></div><div className="footer-links"><a href="#play">Daily draw</a><a href="#leaderboard">Leaderboard</a><a href="#activity">My activity</a><button onClick={() => openModal({ type: "rules" })}>How it works</button></div></div><div className="footer-bottom"><span>PLAY402 · Interactive preview</span><span>Planned for Robinhood Chain · No official affiliation</span><span>ENGLISH / DEMO</span></div></div></footer>
    {toast && <div className="toast" role="status"><span>{toast}</span><button onClick={() => setToast("")} aria-label="Dismiss notification">×</button></div>}
    {modal && <ModalShell onClose={() => setModal(null)} busy={modal.type === "drawing"}>
      {modal.type === "buy" && <><span className="eyebrow">YOUR NEXT LITTLE ADVENTURE</span><h2 id="modal-title">Ready to join?</h2><p>You&apos;re adding {modal.quantity} tickets to round {state.roundId}.</p><div className="modal-total"><span>{modal.quantity} demo tickets</span><strong>{number(modal.quantity)} U</strong></div><p className="notice">This only uses local demo credits. There is no real payment, wallet request or token transfer.</p>{error && <p role="alert" className="field-error">{error}</p>}<button className="button primary full" onClick={() => { if (transact((s) => buyTickets(s, modal.quantity, Date.now(), modal.id), `${modal.quantity} demo tickets added. Your activity and rankings are updated.`)) setModal(null); }}>Confirm demo entry <Arrow /></button><button className="button text-button full" onClick={() => setModal(null)}>Go back</button></>}
      {modal.type === "rename" && <form onSubmit={(e) => { e.preventDefault(); if (transact((s) => renamePlayer(s, nickname), "Your display name is updated across the demo.")) setModal(null); }}><span className="eyebrow">MAKE IT YOURS</span><h2 id="modal-title">What should we call you?</h2><label htmlFor="nickname">Display name</label><input autoComplete="nickname" id="nickname" value={nickname} maxLength={20} onChange={(e) => setNickname(e.target.value)} /><p className="field-help">2–20 letters, numbers, spaces, underscores or hyphens. Stored on this browser only.</p>{error && <p role="alert" className="field-error">{error}</p>}<button className="button primary full" type="submit">Save display name <Arrow /></button></form>}
      {modal.type === "rules" && <><span className="eyebrow">A PREVIEW, NOT A PROMISE</span><h2 id="modal-title">Welcome to the playground.</h2><p>This is a working website prototype for exploring the PLAY402 experience.</p><div className="rules-list"><section><h3>Enter with demo credits</h3><p>Start with 1,000 free U credits. 1 U equals one ticket. Demo purchases update your activity and participation ranking.</p></section><section><h3>Try the daily draw</h3><p>The demo prize uses 65% of round participation. A local, ticket-weighted random selection previews the winner flow. It is not on-chain or verifiable randomness.</p></section><section><h3>Daily, weekly and all-time</h3><p>Boards use UTC calendar days and Monday–Sunday weeks. Ties use player IDs in this preview. These are test conventions, not finalized production rules.</p></section><section><h3>What isn&apos;t connected?</h3><p>No wallet, real payment, blockchain, shared backend or production reward formula. Example PLAY rewards only demonstrate a claim interaction. Activity stays in this browser.</p></section></div><button className="button primary full" onClick={() => { setModal(null); go("play"); }}>Try the demo <Arrow /></button></>}
      {modal.type === "reset" && <><span className="eyebrow">FRESH START</span><h2 id="modal-title">Reset this demo?</h2><p>This replaces only PLAY402&apos;s local demo history, nickname and rewards with the original sample data and 1,000 demo credits. It cannot be undone. Other browser data is untouched.</p><button className="button primary full" onClick={() => { if (transact(() => createDemo(Date.now()), "Demo reset. You have 1,000 demo credits again.")) { setModal(null); setNow(Date.now()); setQuantity("20"); } }}>Reset local demo</button><button className="button text-button full" onClick={() => setModal(null)}>Keep my demo</button></>}
      {modal.type === "draw" && <><span className="eyebrow">TEST THE WHOLE JOURNEY</span><h2 id="modal-title">Preview a draw.</h2><p>Close this demo round now and randomly select one ticket from its {number(stats.tickets)} entries. The result will be saved in this browser.</p><p className="notice">Local simulation only. Real randomness, timing and settlement rules are not implemented.</p>{error && <p role="alert" className="field-error">{error}</p>}<button className="button primary full" onClick={draw}>Run simulated draw <Arrow /></button></>}
      {modal.type === "drawing" && <div className="drawing-state"><span className="draw-loader" /><span className="eyebrow">LOCAL SIMULATION</span><h2 id="modal-title">A little suspense…</h2><p>Selecting a ticket for round {state.roundId}.</p></div>}
      {modal.type === "result" && currentResult && <div className="winner-modal"><span className="eyebrow">ROUND {state.roundId} · SIMULATED RESULT</span><Avatar player={playerFor(currentResult.winnerId, state)} /><h2 id="modal-title">{playerFor(currentResult.winnerId, state).name}&apos;s moment.</h2><div className="winner-amount">{number(currentResult.prize)} <small>U</small></div><p>One ticket, selected from {number(currentResult.tickets)} entries. Demo result only — no real funds moved.</p><button className="button primary full" onClick={() => { setModal(null); go("activity"); }}>View my activity <Arrow /></button><button className="button text-button full" onClick={() => { if (transact((s) => nextRound(s, Date.now()), "A new demo round is open.")) setModal(null); }}>Start next demo round</button></div>}
    </ModalShell>}
  </div>;
}
