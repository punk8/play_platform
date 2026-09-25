import type { Metadata } from 'next';
import LocalReadView from '@/components/local-view/read-view';
export const metadata: Metadata = { title: 'Participation records · Local read-only', description: 'Simulated participation queries for local testing only.', robots: { index: false, follow: false } };
export default function LocalSimulationPage() { return <LocalReadView />; }
