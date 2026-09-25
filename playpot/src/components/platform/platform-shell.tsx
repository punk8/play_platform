import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { PLATFORM_NAV } from '@/lib/platform/view';
import { site } from '@/lib/config';
import { rollpotConfig } from '@/lib/rollpot/config';
import { Icon, type IconName } from './icons';
import { MobileNav } from './mobile-nav';
import { WalletButton } from './wallet-button';
import './vault.css';

const ICONS: Record<string, IconName> = { '/kingdom': 'kingdom', '/founding': 'founding', '/house': 'house', '/distributions': 'distributions', '/support': 'support', '/treasury': 'treasury', '/bond': 'coins' };
const RAIL_LABELS: Record<string, string> = { '/house': 'House', '/distributions': 'Distrib.' };
/** The dApps that run on the platform, in launch order; each is an app tile under the platform pages, not a platform page. */
const APPS: readonly Readonly<{ href: string; name: string; index: string; tagline: string }>[] = [{ href: site.rollpotPath, name: 'Rollpot', index: '01', tagline: 'The daily draw' }];
/** The footer's Rollpot column: the live product's pages once its round contract is configured, the early-ticket page before that. */
const ROLLPOT_LINKS: readonly Readonly<{ href: string; label: string }>[] = rollpotConfig() === null
  ? [{ href: `${site.rollpotPath}#ticket`, label: 'Round #1 · early tickets' }, { href: `${site.rollpotPath}#how-it-works`, label: 'How it works' }]
  : [{ href: site.rollpotPath, label: 'Today\u2019s draw' }, { href: `${site.rollpotPath}/results`, label: 'Results' }, { href: `${site.rollpotPath}/leaderboard`, label: 'Leaderboard' }, { href: `${site.rollpotPath}/how-it-works`, label: 'How it works' }];

/** The platform's frame: an icon rail with the six pages, the apps that run on the platform as tiles, and the wallet at the bottom. */
export function Rail({ current }: { current: string }) {
  return <nav className="rail" aria-label="Playpot platform">
    <Link className="logo" href="/" aria-label="Playpot"><Image unoptimized src="/playpot/brand-icon.png" width={34} height={35} alt="" /></Link>
    {PLATFORM_NAV.filter(item => item.href !== '/rollpot').map(item => <Link key={item.href} href={item.href} className={`item${item.href === current ? ' active' : ''}`} aria-current={item.href === current ? 'page' : undefined}>
      <Icon name={ICONS[item.href] ?? 'kingdom'} size={20} />{RAIL_LABELS[item.href] ?? item.label}
    </Link>)}
    <span className="spacer" aria-hidden="true" />
    <div className="apps" role="group" aria-label="Apps on Playpot">
      <span className="group-lbl">Apps</span>
      {APPS.map(app => <Link key={app.href} href={app.href} className={`app${app.href === current ? ' active' : ''}`} aria-current={app.href === current ? 'page' : undefined}>
        <span className="tile"><Image unoptimized src="/playpot/rollpot-ticket.png" width={30} height={30} alt="" /></span>
        <span className="name">{app.name}</span><span className="sub">dApp · {app.index}</span>
      </Link>)}
    </div>
    <WalletButton variant="rail" />
  </nav>;
}

/** The phone navigation sheet's content: the platform pages, then the apps that run on the platform. */
export function DrawerNav({ current }: { current: string }) {
  return <nav className="drawer-nav" aria-label="Playpot platform">
    <div className="group-lbl">Platform</div>
    {PLATFORM_NAV.filter(item => item.href !== '/rollpot').map(item => <Link key={item.href} href={item.href} className={`nav-item${item.href === current ? ' active' : ''}`} aria-current={item.href === current ? 'page' : undefined}>
      <Icon name={ICONS[item.href] ?? 'kingdom'} size={20} />{item.label}{item.href === current && <span className="now">You are here</span>}
    </Link>)}
    <div className="group-lbl">Apps on Playpot</div>
    {APPS.map(app => <Link key={app.href} href={app.href} className={`nav-app${app.href === current ? ' active' : ''}`} aria-current={app.href === current ? 'page' : undefined}>
      <span className="tile"><Image unoptimized src="/playpot/rollpot-ticket.png" width={34} height={34} alt="" /></span>
      <span className="text"><b>{app.name}</b><small>dApp {app.index} · {app.tagline}</small></span>
      <Icon name="arrow" size={18} className="go" />
    </Link>)}
  </nav>;
}

function Footer({ line }: { line?: string }) {
  return <footer className="site-footer">
    <div className="cols">
      <div><Link className="brand" href="/" aria-label="Playpot"><Image unoptimized src="/playpot/brand-icon.png" width={28} height={29} alt="" /><Image unoptimized src="/playpot/brand-wordmark.png" width={87} height={24} alt="Playpot" /></Link><p className="line">Real dApps. Real contributions. One public ledger.</p></div>
      <div><h4>Platform</h4><ul>{PLATFORM_NAV.filter(item => item.href !== '/rollpot').map(item => <li key={item.href}><Link href={item.href}>{item.label}</Link></li>)}</ul></div>
      <div><h4>Rollpot</h4><ul>{ROLLPOT_LINKS.map(link => <li key={link.href}><Link href={link.href}>{link.label}</Link></li>)}</ul></div>
      <div><h4>Ledger</h4><ul><li><a href="/api/platform/ledger">Public ledger API</a></li>{site.links.map(link => <li key={link.label}><a href={link.href} target="_blank" rel="noopener noreferrer">{link.label}</a></li>)}</ul></div>
    </div>
    <div className="base"><span>{line ?? 'Playpot is the platform behind Rollpot · numbers carry the block they were read at'}</span><span>Rollpot&apos;s {site.tokens.play} rewards are separate from the platform&apos;s {site.tokens.pot} incentives</span></div>
  </footer>;
}

export type ShellProps = Readonly<{
  current: string;
  /** The epoch chip in the top bar (an element with a live dot), when the ledger is ready. */
  status?: ReactNode;
  /** Replaces the wallet control in the top bar. */
  wallet?: ReactNode;
  children: ReactNode;
}>;

/** Rail, sticky top bar, the page body and the footer. */
export function PlatformShell({ current, status, wallet, children }: ShellProps) {
  return <div className="vault shell">
    <a className="skip" href="#content">Skip to content</a>
    <Rail current={current} />
    <div className="main">
      <div className="topbar">
        <div className="title"><MobileNav><DrawerNav current={current} /></MobileNav><Link href="/" aria-label="Playpot"><Image unoptimized src="/playpot/brand-wordmark.png" width={80} height={22} alt="Playpot" /></Link><span className="lbl">Platform</span></div>
        <div className="right">{status}{wallet ?? <WalletButton />}</div>
      </div>
      <main id="content" className="content">{children}</main>
      <Footer />
    </div>
  </div>;
}

/**
 * An app page inside the platform's frame: the rail and the footer are the platform's, the top bar comes with the
 * children (it needs the wallet providers), and the app keeps its own face in between.
 */
export function ProductFrame({ current, footerLine, children }: { current: string; footerLine?: string; children: ReactNode }) {
  return <div className="vault shell product-shell"><Rail current={current} /><div className="main">{children}<Footer line={footerLine} /></div></div>;
}
