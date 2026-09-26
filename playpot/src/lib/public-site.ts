import { site } from './config';

export const X_URL = 'https://x.com/PlayPotFun';
export const WHITEPAPER_PDF = '/whitepaper/playpot-kingdom-whitepaper.pdf';

/** An app destination is shown only when an explicit, usable web URL is configured. */
export function getRollpotLink(value: string | undefined) {
  try {
    const url = new URL(value ?? '');
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return { href: url.toString(), external: true, status: 'Explore the app' } as const;
    }
  } catch { /* An unset destination keeps the public preview local. */ }
  return { href: '/rollpot', external: false, status: 'Opening soon' } as const;
}

export const rollpotLink = getRollpotLink(site.rollpotPath);
