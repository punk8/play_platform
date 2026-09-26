import Link from 'next/link';
import type { ReactNode } from 'react';
import { X_URL } from '@/lib/public-site';
import './public-site.css';

export function Arrow({ diagonal = false }: { diagonal?: boolean }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d={diagonal ? 'M6 18 18 6M6 6h12v12' : 'M4 12h15m-6-6 6 6-6 6'} /></svg>;
}

export function Crest({ className = '' }: { className?: string }) {
  return <svg className={className} width="38" height="42" viewBox="0 0 38 42" fill="none" aria-hidden="true"><path d="M4 8 11 13 19 4 27 13 34 8l-4 20-11 10L8 28Z" stroke="currentColor" strokeWidth="1.2" /><path d="M10 18h18M11 23h16M14 28h10M19 4v8" stroke="currentColor" strokeWidth="1.2" /><circle cx="19" cy="18" r="2" fill="currentColor" /><path d="m2 3 2 2M34 3l2-2M19 0v2" stroke="currentColor" /></svg>;
}

export function SiteShell({ children, current = 'home' }: { children: ReactNode; current?: 'home' | 'apps' | 'whitepaper' | 'rollpot' }) {
  return <div className="public-site">
    <a className="public-skip" href="#main-content">Skip to content</a>
    <header className="public-header">
      <Link className="public-brand" href="/" aria-label="Playpot home"><Crest /><span>Playpot<small>THE KINGDOM OF PLAY</small></span></Link>
      <nav className="public-nav" aria-label="Main navigation">
        <Link href="/#mechanism">Mechanism</Link>
        <Link href="/apps" aria-current={current === 'apps' || current === 'rollpot' ? 'page' : undefined}>Apps</Link>
        <Link href="/whitepaper" aria-current={current === 'whitepaper' ? 'page' : undefined}>Whitepaper</Link>
        <a href={X_URL} target="_blank" rel="noopener noreferrer" aria-label="Playpot on X (opens in a new tab)">Follow on X <Arrow diagonal /></a>
      </nav>
    </header>
    <main id="main-content">{children}</main>
    <footer className="public-footer">
      <div className="footer-top"><Link href="/" className="footer-brand"><Crest /><span>A little play.<br /><em>A larger possibility.</em></span></Link><div className="footer-links"><Link href="/#mechanism">The mechanism</Link><Link href="/apps">Explore apps</Link><Link href="/whitepaper">Read the whitepaper</Link><a href={X_URL} target="_blank" rel="noopener noreferrer">Follow on X <Arrow diagonal /></a></div></div>
      <div className="footer-bottom"><span>© {new Date().getFullYear()} Playpot</span><span>A kingdom in the making.</span><span>Public introduction · Prelaunch</span></div>
    </footer>
  </div>;
}
