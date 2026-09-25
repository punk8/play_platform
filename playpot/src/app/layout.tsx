import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '@/components/site/providers';
import { site } from '@/lib/config';
import { publicConfig } from '@/lib/platform/config';
import './globals.css';

// Site-wide defaults for the Playpot platform. Product pages (Rollpot at /rollpot) set their own title and share card.
// The wallet providers are mounted once here, with the configuration the server read, so a connection carries
// across every page instead of reconnecting on each navigation.
export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: 'Playpot',
  description: 'Playpot is the platform behind Rollpot, the daily draw.',
  applicationName: 'Playpot',
  icons: { icon: '/playpot/brand-icon.png', apple: '/playpot/brand-icon.png' },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = { themeColor: '#0b0c09', width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <html lang="en"><body><Providers config={publicConfig()}>{children}</Providers></body></html>;
}
