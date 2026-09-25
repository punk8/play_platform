import Link from 'next/link';
import { PlatformShell } from '@/components/platform/platform-shell';
import { site } from '@/lib/config';

export const metadata = { title: 'Rollpot on Playpot' };

export default function RollpotPage() {
  return <PlatformShell current="/rollpot">
    <h1>Rollpot</h1>
    <p>The daily draw on Playpot is opening soon.</p>
    {site.rollpotPath !== '/rollpot' && <Link href={site.rollpotPath}>Visit Rollpot</Link>}
  </PlatformShell>;
}
