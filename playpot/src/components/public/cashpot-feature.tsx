import { Arrow } from './site-shell';

export function CashpotFeature({ compact = false }: { compact?: boolean }) {
  return <article className={`public-app-feature${compact ? ' compact' : ''}`}>
    <div className="app-art cashpot-art" aria-hidden="true"><svg className="cashpot-mark" viewBox="0 0 160 160" fill="none"><path d="M108 42a49 49 0 1 0 0 76" stroke="currentColor" strokeWidth="9" strokeLinecap="round" /><path d="M110 65v30m-15-15h30" stroke="#78633e" strokeWidth="6" strokeLinecap="round" /></svg><span className="app-art-caption">YOUR CAPITAL. A CLEARER VIEW.</span></div>
    <div className="app-story"><div className="app-kicker"><span>APP No. 02</span><span className="public-status"><i />Experimental preview</span></div><h3>CashPot<span>Liquidity, with intention.</span></h3><p>Explore owner positions, liquidity ranges and pool research. CashPot brings a clearer view of your capital into the Playpot ecosystem.</p><p className="app-small">Live deposits are not available. Position reads require a configured deployment; local wallet actions require explicit review.</p><a className="public-button gold" href="/cashpot">Explore CashPot<Arrow /></a></div>
  </article>;
}
