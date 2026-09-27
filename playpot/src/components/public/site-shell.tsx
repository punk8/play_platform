import Link from 'next/link';
import type { ReactNode } from 'react';
import { X_URL } from '@/lib/public-site';
import { BrandMark } from '@/components/site/brand-mark';
import './public-site.css';
import './type.css';

export function Arrow({ diagonal = false }: { diagonal?: boolean }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d={diagonal ? 'M6 18 18 6M6 6h12v12' : 'M4 12h15m-6-6 6 6-6 6'} /></svg>;
}

/** The X logo, for links to Playpot's account on X. Given a `label`, it stands in for that word and is announced as it. */
export function XLogo({ label }: { label?: string }) {
  const access = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true };
  return <svg className="x-logo" viewBox="0 0 24 24" fill="currentColor" {...access}><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg>;
}

export function SiteShell({ children, current = 'home' }: { children: ReactNode; current?: 'home' | 'apps' | 'whitepaper' | 'rollpot' }) {
  return <div className="public-site">
    <a className="public-skip" href="#main-content">Skip to content</a>
    <header className="public-header">
      <Link className="public-brand" href="/" aria-label="Playpot home"><BrandMark width={38} height={42} /><span>Playpot</span><small>THE KINGDOM OF PLAY</small></Link>
      <nav className="public-nav" aria-label="Main navigation">
        <Link href="/#mechanism">Mechanism</Link>
        <Link href="/apps" aria-current={current === 'apps' || current === 'rollpot' ? 'page' : undefined}>Apps</Link>
        <Link href="/whitepaper" aria-current={current === 'whitepaper' ? 'page' : undefined}>Whitepaper</Link>
        <a href={X_URL} target="_blank" rel="noopener noreferrer" aria-label="Playpot on X (opens in a new tab)">Follow on <XLogo label="X" /></a>
      </nav>
    </header>
    <main id="main-content">{children}</main>
    <footer className="public-footer">
      <div className="footer-top"><Link href="/" className="footer-brand"><BrandMark width={48} height={53} /><span>A little play.<br /><em>A larger possibility.</em></span></Link><div className="footer-links"><Link href="/#mechanism">The mechanism</Link><Link href="/apps">Explore apps</Link><Link href="/whitepaper">Read the whitepaper</Link><a href={X_URL} target="_blank" rel="noopener noreferrer">Follow on <XLogo label="X" /></a></div></div>
      <div className="footer-bottom"><span>© {new Date().getFullYear()} Playpot</span><span>A kingdom in the making.</span><span>Public introduction · Prelaunch</span></div>
    </footer>
  </div>;
}
