import Image from 'next/image';
import Link from 'next/link';
import { rollpotLink } from '@/lib/public-site';
import { Arrow } from './site-shell';

export function AppFeature({ compact = false }: { compact?: boolean }) {
  return <article className={`public-app-feature${compact ? ' compact' : ''}`}>
    <div className="app-art" aria-hidden="true"><div className="app-art-orbit orbit-one" /><div className="app-art-orbit orbit-two" /><span className="app-art-star star-one">✧</span><span className="app-art-star star-two">✦</span><Image src="/playpot/step-drum.png" width={1000} height={750} alt="" className="app-drum" /><span className="app-art-caption">ONE ROUND. A WORLD OF POSSIBILITY.</span></div>
    <div className="app-story"><div className="app-kicker"><span>APP No. 01</span><span className="public-status"><i />{rollpotLink.status}</span></div><h3>Rollpot<span>Play starts here.</span></h3><p>A daily draw. A shared moment of anticipation. Rollpot is the first app planned for the Playpot ecosystem, bringing a simple experience into a much bigger story.</p><p className="app-small">Its intended role: turn real app activity into a contribution to the kingdom.</p><Link className="public-button gold" href={rollpotLink.href} {...(rollpotLink.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{rollpotLink.external ? 'Visit Rollpot' : 'Discover Rollpot'}<Arrow diagonal={rollpotLink.external} /></Link></div>
  </article>;
}
