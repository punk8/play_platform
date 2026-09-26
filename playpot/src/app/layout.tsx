import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { site } from '@/lib/config';
import './globals.css';

// The public introduction does not request a wallet or initialize financial app providers.
export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: 'Playpot',
  description: 'A kingdom built through real activity, shared reserves, and verified contribution. Meet the Playpot ecosystem.',
  applicationName: 'Playpot',
  icons: { icon: '/playpot/brand-icon.png', apple: '/playpot/brand-icon.png' },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = { themeColor: '#081711', width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
