import type { Metadata } from 'next';
import Link from 'next/link';
import { AppFeature } from '@/components/public/app-feature';
import { CashpotFeature } from '@/components/public/cashpot-feature';
import { Arrow, SiteShell } from '@/components/public/site-shell';

export const metadata: Metadata = { title: 'Apps — Playpot', description: 'Meet the apps in the Playpot ecosystem, from Rollpot’s daily draw to CashPot’s liquidity workspace.' };

export default function AppsPage() {
  return <SiteShell current="apps"><section className="public-page-intro"><p className="public-eyebrow">THE PLAYPOT APP DIRECTORY</p><h1>Different experiences.<br /><em>One growing kingdom.</em></h1><p>The apps are where the story becomes an experience.<br className="desktop-break" /> Each can bring real activity into the Playpot ecosystem.</p></section><section className="public-section directory-section" aria-label="Apps on Playpot"><div className="directory-heading"><span>THE FIRST CHAPTER</span><span>02 APPS</span></div><AppFeature /><CashpotFeature /><div className="directory-future"><span className="future-mark" aria-hidden="true">✧</span><div><h2>Room for more stories.</h2><p>Rollpot and CashPot are the beginning. Future apps will appear here as their plans become public.</p></div><Link href="/whitepaper" className="public-text-link">Understand the ecosystem <Arrow /></Link></div></section></SiteShell>;
}
