import type { Metadata } from 'next';
import LocalV8View from '@/components/local-v8/view';

export const metadata: Metadata = {
  title: 'V8 · Local simulation', description: 'Independent local simulation: current round, personal tickets and round test leaderboard.',
  robots: { index: false, follow: false },
};
export default function LocalV8Page() { return <LocalV8View />; }
