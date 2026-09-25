import Image from "next/image";
import { leaderboard, periodStart, roundStats, type DemoState, type Period } from "@/lib/demo/model";
import type { NewSiteStyle } from "@/lib/demo/appearance";

const format = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });
const day = (value: number) => new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
type RankedPlayer = ReturnType<typeof leaderboard>[number];

function PlayerMark({ player }: { player: RankedPlayer }) {
  return <span className={`player-avatar ${player.color}`} aria-hidden="true">{player.name.slice(0, 2).toUpperCase()}</span>;
}

function PersonalStanding({ player, period }: { player: RankedPlayer; period: Period }) {
  return <a href="#activity" className="personal-standing" aria-label={`Your ${period} rank: ${player.rank}. ${player.name}, ${format(player.amount)} U participation. View your activity.`}>
    <span className="personal-rank">#{player.rank}</span>
    <span className="personal-name"><small>YOUR PLACE</small><strong>{player.name}<em>You</em></strong></span>
    <span className="personal-amount"><strong>{format(player.amount)} <small>U</small></strong><small>participation</small></span>
    <span className="standing-arrow" aria-hidden="true">↗</span>
  </a>;
}

function RankRows({ players }: { players: RankedPlayer[] }) {
  return <ol className="spotlight-rows" aria-label="Leading players">
    {players.slice(0, 5).map((player) => <li key={player.id} className={`spotlight-row place-${player.rank}${player.id === "you" ? " is-you" : ""}`}>
      <span className="spotlight-position" aria-label={`Rank ${player.rank}`}>{String(player.rank).padStart(2, "0")}</span>
      <PlayerMark player={player} />
      <span className="spotlight-name"><strong>{player.name}</strong><small>{player.id === "you" ? "You · Demo player" : player.wallet}</small></span>
      <span className="spotlight-amount"><strong>{format(player.amount)}</strong><small> U</small></span>
    </li>)}
  </ol>;
}

function Podium({ players }: { players: RankedPlayer[] }) {
  return <ol className="honor-podium" aria-label="Leading players">
    {players.slice(0, 3).map((player) => <li key={player.id} className={`honor-player honor-${player.rank}`}>
      <span className="honor-caption">{player.rank === 1 ? "COMMUNITY LEADER" : `NO. ${String(player.rank).padStart(2, "0")}`}</span>
      <div className="honor-avatar"><PlayerMark player={player} /><span className="honor-medal" aria-label={`Rank ${player.rank}`}>{player.rank}</span></div>
      <strong className="honor-name">{player.name}</strong>
      <span className="honor-amount">{format(player.amount)} <small>U</small></span>
      <span className="honor-note">participation</span>
      <span className="honor-step" aria-hidden="true">0{player.rank}</span>
    </li>)}
  </ol>;
}

function HeritageLeaders({ players }: { players: RankedPlayer[] }) {
  return <ol className="heritage-leaders" aria-label="Leading players">
    {players.slice(0, 3).map((player) => <li key={player.id} className={`heritage-leader place-${player.rank}`}>
      <span className="heritage-position" aria-label={`Rank ${player.rank}`}>{String(player.rank).padStart(2, "0")}</span>
      <PlayerMark player={player} />
      <span className="heritage-player"><strong>{player.name}</strong><small>{player.id === "you" ? "You · Demo player" : player.rank === 1 ? "Community leader" : "Community player"}</small></span>
      <span className="heritage-total"><strong>{format(player.amount)} <small>U</small></strong><small>participation</small></span>
    </li>)}
  </ol>;
}

function DrawFeature({ state, now, carnival = false }: { state: DemoState; now: number; carnival?: boolean }) {
  const stats = roundStats(state);
  const seconds = Math.max(0, Math.floor((state.closesAt - now) / 1000));
  const countdown = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");
  const status = state.status === "settled" ? "Round complete" : seconds > 0 ? "Entries open" : "Entries closed";
  return <section className="draw-feature" aria-label="Current demo draw">
    {carnival && <Image className="carnival-prize-art" src="/demo/carnival-chips.png" alt="" width={1254} height={1254} unoptimized />}
    <div className="draw-feature-heading"><span>DAILY DRAW / {String(state.roundId).padStart(3, "0")}</span><span className="draw-feature-status"><i />{status}</span></div>
    <div className="draw-feature-prize"><span className="draw-feature-label">The shared prize</span><strong>{format(stats.prize)}<small>U</small></strong><span className="draw-feature-note">One round. One randomly selected winner.</span></div>
    <div className="draw-feature-clock"><span>{state.status === "settled" ? "THIS ROUND" : "ENTRIES CLOSE IN"}</span><strong>{state.status === "settled" ? "Complete" : !seconds ? "Closed" : countdown}</strong><small>Simulated · {format(stats.tickets)} tickets</small></div>
    <div className="draw-feature-action"><a className="button primary" href="#play">{state.status === "settled" ? "View the draw" : "Enter the draw"}<span aria-hidden="true">↗</span></a><small>1 U / ticket · Demo credits only</small></div>
  </section>;
}

export function HomeVariants({ style, state, period, now, onPeriodChange, onRules }: {
  style: NewSiteStyle;
  state: DemoState;
  period: Period;
  now: number;
  onPeriodChange: (period: Period) => void;
  onRules: () => void;
}) {
  const players = leaderboard(state, period, now);
  const you = players.find((player) => player.id === "you")!;
  const periodLabel = period === "all-time" ? "All demo history" : period === "daily" ? `${day(now)} · UTC` : `${day(periodStart(period, now))} – ${day(now)} · UTC`;

  return <section className={`variant-home ${style}-home site-width`} aria-label={`${style} homepage`}>
    <div className="variant-intro">
      {style === "heritage" ? <>
        <span className="eyebrow">THE DAILY COMMUNITY DRAW</span>
        <h1>PLAY<span>402</span></h1>
        <p>A daily draw. A shared possibility. Find your place in the community.</p>
      </> : <>
      <span className="eyebrow">{style === "arena" ? "SMALL ENTRIES. SHARED ENERGY." : style === "club" ? "A PLACE FOR A LITTLE PLAY" : style === "carnival" ? "WELCOME TO THE PLAYGROUND" : "PARTICIPATION, IN PERSPECTIVE"}</span>
      <h1>{style === "arena" ? <>Small entry.<br /><span>Big energy.</span></> : style === "club" ? <>Good company.<br /><span>New possibilities.</span></> : style === "carnival" ? <>A little play.<br /><span>A little magic.</span></> : <>The community,<br /><span>in play.</span></>}</h1>
      <p>{style === "arena" ? "Join the daily draw. Meet the players making their mark." : style === "club" ? "A daily draw, a shared possibility, and the people who make it all happen." : style === "carnival" ? "A shared prize. A little suspense. Your people, all in one place." : "Every entry is part of the story. Explore the numbers. Find your place."}</p>
      <button className="text-link intro-rules" onClick={onRules}>How it works <span aria-hidden="true">↗</span></button>
      </>}
    </div>

    <DrawFeature state={state} now={now} carnival={style === "carnival"} />

    <section className="leaderboard-spotlight" aria-labelledby="spotlight-title">
      <div className="spotlight-heading"><div><span className="eyebrow">{style === "club" ? "COMMUNITY LEADERBOARD" : "COMMUNITY STANDINGS"}</span><h2 id="spotlight-title">{style === "club" ? "A little recognition." : "Leaderboard"}<span className="board-count">{players.length} players</span></h2></div><a href="#leaderboard" className="full-board-link">Full board <span aria-hidden="true">↗</span></a></div>
      <div className="spotlight-toolbar"><div className="period-tabs" role="group" aria-label="Leaderboard period">{(["daily", "weekly", "all-time"] as const).map((item) => <button key={item} type="button" onClick={() => onPeriodChange(item)} aria-pressed={period === item}>{item === "daily" ? "Daily" : item === "weekly" ? "Weekly" : "All-time"}</button>)}</div><span className="spotlight-period">{periodLabel}</span></div>
      {style === "pulse" && <PersonalStanding player={you} period={period} />}
      {style === "heritage" ? <HeritageLeaders players={players} /> : style === "club" || style === "carnival" ? <Podium players={players} /> : <><div className="spotlight-columns" aria-hidden="true"><span>RANK / PLAYER</span><span>PARTICIPATION</span></div><RankRows players={players} /></>}
      {style !== "pulse" && <PersonalStanding player={you} period={period} />}
      <div className="spotlight-foot"><span>Ranked by participation, not winnings. Demo data.</span><a href="#leaderboard">See all players <span aria-hidden="true">→</span></a></div>
    </section>

    <div className="variant-bottom-note"><span><b>One ticket. One possibility.</b> Start with free demo credits.</span><span>No wallet required · No real funds</span><button className="text-link" onClick={onRules}>Explore the rules <span aria-hidden="true">↗</span></button></div>
  </section>;
}
