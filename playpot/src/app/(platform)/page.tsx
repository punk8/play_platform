import Link from 'next/link';
import type { Metadata } from 'next';
import { AppFeature } from '@/components/public/app-feature';
import { CashpotFeature } from '@/components/public/cashpot-feature';
import { HeroScene } from '@/components/public/hero-scene';
import { Mechanism } from '@/components/public/mechanism';
import { Arrow, SiteShell } from '@/components/public/site-shell';
import { BrandMark } from '@/components/site/brand-mark';

export const metadata: Metadata = {
  title: 'Playpot — A kingdom built through play',
  description: 'Discover the Playpot ecosystem: real app activity, shared external reserves, and incentives grounded in verified contribution. Start with the mechanism, the whitepaper, Rollpot, and CashPot.',
};

export default function HomePage() {
  return <SiteShell>
    <section className="public-hero">
      <HeroScene />
      <div className="hero-copy"><h1><span className="hero-line line-1">Small moments.</span><br /><em><span className="hero-line line-2">A lasting</span><br /><span className="hero-line line-3">kingdom.</span></em></h1><p className="hero-description">Apps contribute real revenue. Revenue builds a shared reserve of external assets. Verified contributions can earn bounded POT incentives, helping the ecosystem grow.</p><div className="public-actions"><Link href="/#mechanism" className="public-button gold">Discover the mechanism <Arrow /></Link><Link href="/whitepaper" className="public-text-link">Read the whitepaper <Arrow diagonal /></Link></div><p className="hero-footnote"><i />A kingdom in the making. The story starts here.</p></div>
      <div className="hero-scroll-cue" aria-hidden="true"><span>BEGIN THE JOURNEY</span><i /></div>
    </section>
    <div className="public-principles" aria-label="Playpot principles"><span>Rooted in real activity</span><i>✦</i><span>Built on shared reserves</span><i>✦</i><span>Recognizing real contribution</span></div>
    <section id="mechanism" className="public-section mechanism-section">
      <div className="section-heading"><div><p className="public-eyebrow">01 / THE MECHANISM</p><h2>A cycle that gives<br /><em>play a purpose.</em></h2></div><p>Every kingdom needs a foundation.<br />Ours begins with real revenue, grows through external reserves, and supports the people and apps behind it.</p></div>
      <Mechanism />
      <p className="mechanism-disclosure">An illustration of the proposed mechanism. Asset eligibility, verification rules and incentive limits will be defined by published policies.</p>
    </section>
    <section className="public-section public-apps-section"><div className="section-heading"><div><p className="public-eyebrow">02 / THE APPS</p><h2>A kingdom begins<br /><em>with useful apps.</em></h2></div><Link className="public-text-link" href="/apps">Explore the app directory <Arrow /></Link></div><AppFeature compact /><CashpotFeature compact /></section>
    <section className="public-paper-banner"><div className="paper-seal"><BrandMark width={42} height={47} /></div><p className="public-eyebrow">THE IDEAS BEHIND THE KINGDOM</p><h2>Built with intention.<br /><em>Written in the open.</em></h2><p>Go deeper into the shared reserve, the role of POT,<br className="desktop-break" /> and Real + Fair Proof of Liquidity.</p><Link className="public-button ink" href="/whitepaper">Open the whitepaper <Arrow /></Link><span className="paper-corner corner-left" aria-hidden="true" /><span className="paper-corner corner-right" aria-hidden="true" /></section>
  </SiteShell>;
}
