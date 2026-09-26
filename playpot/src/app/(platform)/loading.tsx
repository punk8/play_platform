import { SiteShell } from '@/components/public/site-shell';

/** Keep the public introduction free of financial panels while a route loads. */
export default function Loading() {
  return <SiteShell><div className="public-page-intro" role="status"><p className="public-eyebrow">PLAYPOT</p><p>Opening the next chapter…</p></div></SiteShell>;
}
