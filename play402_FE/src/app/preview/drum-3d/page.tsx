import type { Metadata } from 'next';
import DrumPreview from '@/components/drum-3d/preview';
export const metadata: Metadata = { title: 'The ticket flight — 3D preview' };
export default function DrumPreviewPage() { return <DrumPreview />; }
