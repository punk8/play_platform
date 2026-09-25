import type { ReactNode } from 'react';

/** The Vault icon set: Phosphor-style line icons on a 24 grid, 1.5 stroke, round caps, drawn in currentColor. */
const PATHS: Record<string, ReactNode> = {
  kingdom: <><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><rect x="4" y="13" width="7" height="7" rx="1" /><rect x="13" y="13" width="7" height="7" rx="1" /></>,
  founding: <><circle cx="7.5" cy="15.5" r="3.5" /><path d="M10 13 19 4M16 7l2.5 2.5M13.5 9.5 16 12" /></>,
  house: <><path d="M4 11l8-7 8 7v9H4z" /><path d="M10 20v-6h4v6" /></>,
  distributions: <><path d="M12 3v10M8 9l4 4 4-4" /><path d="M4 14v5h16v-5M4 14h4l1.5 2.5h5L16 14h4" /></>,
  support: <><path d="M12 20v-9" /><path d="M12 11c0-4-3-6-7-6 0 4 3 6 7 6z" /><path d="M12 14c0-3.5 3-5.5 7-5.5 0 4-3 5.5-7 5.5z" /></>,
  treasury: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="12" cy="12" r="4" /><path d="M12 8v2M12 14v2M8 12h2M14 12h2M6 20v2M18 20v2" /></>,
  dice: <><rect x="3" y="3" width="18" height="18" rx="4" /><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" /><circle cx="16" cy="8" r="1.2" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="8" cy="16" r="1.2" fill="currentColor" stroke="none" /><circle cx="16" cy="16" r="1.2" fill="currentColor" stroke="none" /></>,
  wallet: <><path d="M3 7v11a2 2 0 0 0 2 2h16V8H5a2 2 0 0 1 0-4h13v4" /><circle cx="17" cy="14" r="1.2" fill="currentColor" stroke="none" /></>,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3.5 2" /></>,
  ledger: <><path d="M6 3h12v18l-2.5-2-2.5 2-2.5-2L8 21l-2-2z" /><path d="M9 8h6M9 12h6M9 16h4" /></>,
  shield: <><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M9 12l2 2 4-4" /></>,
  users: <><circle cx="9" cy="9" r="3" /><circle cx="16.5" cy="8.5" r="2.5" /><path d="M3 20c0-3.5 2.5-5.5 6-5.5s6 2 6 5.5" /><path d="M16.5 14.5c3 0 4.5 2 4.5 5" /></>,
  chart: <><path d="M4 20h16" /><path d="M4 16l5-5 4 3 7-7" /><path d="M16 7h4v4" /></>,
  coins: <><ellipse cx="12" cy="7" rx="7" ry="3" /><path d="M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7" /><path d="M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5" /></>,
  root: <><circle cx="12" cy="5" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="18" r="2" /><path d="M12 7v4M12 11l-6 5M12 11l6 5" /></>,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  seat: <><path d="M6 10V7a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v3" /><path d="M4 12a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5H4z" /><path d="M6 17v2M18 17v2" /></>,
  arrow: <path d="M4 12h15M13 5l7 7-7 7" />,
  'arrow-ne': <path d="M7 17 17 7M8 7h9v9" />,
  check: <path d="M4 12l5 5L20 6" />,
  star: <path d="M12 0c.9 6.9 5.1 11.1 12 12-6.9.9-11.1 5.1-12 12-.9-6.9-5.1-11.1-12-12 6.9-.9 11.1-5.1 12-12z" fill="currentColor" stroke="none" />,
  info: <><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5" /><circle cx="12" cy="8" r=".9" fill="currentColor" stroke="none" /></>,
  warning: <><path d="M12 4 21 20H3z" /><path d="M12 10v4" /><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  ticket: <><path d="M4 8V6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2a2 2 0 0 0 0 4v2a2 2 0 0 0 0 4v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a2 2 0 0 0 0-4v-2a2 2 0 0 0 0-4z" /><path d="M14 5v14" /></>,
  calendar: <><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M8 3v4M16 3v4" /></>,
  vote: <><path d="M5 12l3 3 6-7" /><path d="M4 18h16" /><path d="M6 21h12" /></>,
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, className = '', title }: { name: IconName; size?: number; className?: string; title?: string }) {
  const paths = PATHS[name];
  return <svg className={`ic ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>{title ? <title>{title}</title> : null}{paths}</svg>;
}
