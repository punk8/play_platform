/** Public configuration read from NEXT_PUBLIC_* at build time; every value has a safe default. */
export const site = {
  url: (process.env.NEXT_PUBLIC_SITE_URL || 'https://playpot.fun').replace(/\/$/, ''),
  /** The separate Rollpot site. The local page is a placeholder until its URL is configured. */
  rollpotPath: (process.env.NEXT_PUBLIC_ROLLPOT_URL || '/rollpot').replace(/\/$/, ''),
  launchWindow: process.env.NEXT_PUBLIC_LAUNCH_WINDOW || 'Opening soon',
  walletConnectProjectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || '',
  drumCapacity: Number(process.env.NEXT_PUBLIC_DRUM_CAPACITY || 320),
  drumCapacityMobile: Number(process.env.NEXT_PUBLIC_DRUM_CAPACITY_MOBILE || 160),
  /** Token symbols shown in copy. Two unrelated tokens: PLAY belongs to Rollpot, POT to the Playpot platform. Final names are frozen by configuration, never hard-coded in copy. */
  tokens: {
    play: process.env.NEXT_PUBLIC_PLAY_SYMBOL || 'PLAY',
    pot: process.env.NEXT_PUBLIC_POT_SYMBOL || 'POT',
  },
  links: [
    { label: 'X', href: process.env.NEXT_PUBLIC_X_URL || '' },
    { label: 'Telegram', href: process.env.NEXT_PUBLIC_TELEGRAM_URL || '' },
    { label: 'Discord', href: process.env.NEXT_PUBLIC_DISCORD_URL || '' },
    { label: 'Farcaster', href: process.env.NEXT_PUBLIC_FARCASTER_URL || '' },
    { label: 'Docs', href: process.env.NEXT_PUBLIC_DOCS_URL || '' },
  ].filter(link => /^https?:\/\//.test(link.href)),
};
