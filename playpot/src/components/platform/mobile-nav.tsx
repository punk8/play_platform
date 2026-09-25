'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';

/**
 * The phone navigation: a menu button in the top bar that opens a full-screen sheet holding the platform's
 * navigation (rendered by the server and passed as children). Focus moves into the sheet and stays there while it is
 * open; it closes on Escape, on navigation and when the window grows past the phone layout, and focus returns to the
 * menu button.
 */
export function MobileNav({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  // Navigating closes the sheet: the state is keyed to the path it was opened on.
  const pathname = usePathname();
  const [openedOn, setOpenedOn] = useState(pathname);
  if (open && openedOn !== pathname) { setOpen(false); setOpenedOn(pathname); }
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); return; }
      if (event.key !== 'Tab' || !sheet.current) return;
      const stops = [...sheet.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')];
      if (stops.length === 0) return;
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    sheet.current?.querySelector<HTMLElement>('.drawer-head .menu-btn')?.focus();
    // Rotating a tablet or widening the window brings the rail back; the sheet would sit under it with no close button.
    const wide = window.matchMedia('(min-width: 901px)');
    const onWide = () => { if (wide.matches) setOpen(false); };
    wide.addEventListener('change', onWide);
    const trigger = toggle.current;
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
      wide.removeEventListener('change', onWide);
      trigger?.focus({ preventScroll: true });
    };
  }, [open]);
  return <>
    <button ref={toggle} type="button" className="menu-btn" aria-label={open ? 'Close the menu' : 'Menu'} aria-expanded={open} aria-controls="mobile-nav" onClick={() => { setOpenedOn(pathname); setOpen(value => !value); }}><Icon name={open ? 'close' : 'menu'} size={20} /></button>
    {open && <div ref={sheet} id="mobile-nav" className="drawer" role="dialog" aria-modal="true" aria-label="Playpot navigation">
      <div className="drawer-head">
        <Link href="/" aria-label="Playpot"><Image unoptimized src="/playpot/brand-wordmark.png" width={80} height={22} alt="Playpot" /></Link>
        <button type="button" className="menu-btn" aria-label="Close the menu" onClick={() => setOpen(false)}><Icon name="close" size={20} /></button>
      </div>
      {children}
    </div>}
  </>;
}
