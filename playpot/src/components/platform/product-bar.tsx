'use client';

import type React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { MobileNav } from './mobile-nav';
import { WalletButton } from './wallet-button';

/**
 * The platform's top bar for an app page: the app's mark and name, its place on the platform, its status and the
 * wallet. The app's own page renders below it. `nav` is the phone navigation sheet's content (the platform's DrawerNav).
 */
export function ProductBar({ href, name, label, status, live = true, nav }: { href: string; name: string; label: string; status?: string; live?: boolean; nav?: React.ReactNode }) {
  return <div className="topbar product-bar">
    <div className="title">
      {nav && <MobileNav>{nav}</MobileNav>}
      <Link href={href} className="app-brand" aria-label={`${name} on Playpot`}><Image unoptimized src="/playpot/rollpot-ticket.png" width={30} height={30} alt="" /><span className="app-name">{name}</span></Link>
      <span className="lbl">{label}</span>
    </div>
    <div className="right">
      {status && <span className="chip"><span className={`dot${live ? ' live' : ' off'}`} />{status}</span>}
      <WalletButton />
    </div>
  </div>;
}
