'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { Pause } from '@phosphor-icons/react/dist/csr/Pause';
import { Play } from '@phosphor-icons/react/dist/csr/Play';
import { ArrowCounterClockwise } from '@phosphor-icons/react/dist/csr/ArrowCounterClockwise';
import { ArrowsLeftRight } from '@phosphor-icons/react/dist/csr/ArrowsLeftRight';
import type { DrumExperience, Quality } from './scene';
import './scene.css';
import './preview.css';

export default function DrumPreview() {
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<DrumExperience | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'flying' | 'landed' | 'error'>('loading');
  const [quantity, setQuantity] = useState(25);
  const [arrived, setArrived] = useState(0);
  const [paused, setPaused] = useState(false);
  const [quality, setQuality] = useState<Quality>('auto');
  const [retry, setRetry] = useState(0);
  const [reduced, setReduced] = useState(false);
  const [spinning, setSpinning] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let experience: DrumExperience | undefined;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const onPreference = () => { setReduced(media.matches); setPaused(media.matches); experience?.setReducedMotion(media.matches); };
    import('./scene').then(async ({ createDrumExperience }) => {
      if (cancelled || !host.current) return;
      experience = await createDrumExperience(host.current, {
        onReady: () => { if (!cancelled) setStatus('ready'); },
        onArrive: (count) => { if (!cancelled) setArrived(count); },
        onComplete: () => { if (!cancelled) setStatus('landed'); },
        onError: () => { if (!cancelled) setStatus('error'); },
        onSpinChange: (value) => { if (!cancelled) setSpinning(value); },
      });
      if (cancelled) { experience.dispose(); return; }
      engine.current = experience;
      onPreference();
    }).catch((error: unknown) => { console.error('Drum preview initialization failed', error); if (!cancelled) setStatus('error'); });
    media.addEventListener('change', onPreference);
    return () => { cancelled = true; media.removeEventListener('change', onPreference); engine.current = null; experience?.dispose(); };
  }, [retry]);
  const ready = status !== 'loading' && status !== 'error';
  function fly() {
    if (!engine.current || !trigger.current || status === 'flying' || spinning) return;
    if (engine.current.fly(quantity, trigger.current.getBoundingClientRect())) {
      setArrived(0); setPaused(reduced); setStatus('flying');
    }
  }
  function reset() { engine.current?.reset(); setStatus('ready'); setArrived(0); }
  return <div className="drum-preview">
    <a className="dp-skip" href="#flight-controls">Skip to flight controls</a>
    <header className="dp-header">
      <Link href="/" aria-label="Playpot home" className="dp-brand">
        <Image src="/playpot/brand-icon.png" alt="" width={157} height={160} unoptimized />
        <Image src="/playpot/brand-wordmark.png" alt="playpot" width={431} height={116} unoptimized />
      </Link>
      <div className="dp-header-label"><span /> THE TICKET FLIGHT</div>
      <Link className="dp-back" href="/">Back to today <ArrowRight size={18} /></Link>
    </header>
    <main>
      <section className="dp-hero" aria-label="Interactive Playpot ticket flight preview">
        <div className="dp-canvas" ref={host} />
        <div className="dp-copy">
          <p className="dp-eyebrow">A LITTLE PREVIEW OF WHAT’S NEXT</p>
          <h1>A little ticket.<br />A big <em>possibility.</em></h1>
          <p className="dp-intro">Watch your tickets take flight.</p>
          <p className="dp-description">A turn in the air. A tumble into the drum.<br /> A little moment of possibility.</p>
          <div className="dp-prize"><span>TODAY’S PRIZE POOL</span><strong>$12,480<span>USD</span></strong><p>One winning ticket. One daily draw.</p></div>
        </div>
        {!ready && <div className="dp-loading" role="status">
          {status === 'error' ? <><strong>The scene couldn’t open.</strong><p>Try loading the preview again.</p><button onClick={() => { setStatus('loading'); setRetry(v => v + 1); }}>Try again</button></>
            : <><span className="dp-loader" /><span>Setting the scene…</span></>}
        </div>}
        <div className="dp-stage-caption"><span className="dp-live-dot" /> {reduced ? 'Reduced motion is on' : 'Tap drum or dice · Drag to explore'}<ArrowsLeftRight size={17} /></div>
        <div className="dp-controls" id="flight-controls">
          <div className="dp-controls-top"><div><h2>Your next tickets</h2><p>Choose a flight to preview.</p></div><div className="dp-presets" role="group" aria-label="Tickets in the animation">{[1, 10, 25].map(n => <button disabled={status === 'flying'} key={n} aria-pressed={quantity === n} onClick={() => { setQuantity(n); if (status === 'landed') { setStatus('ready'); setArrived(0); } }}>{n}</button>)}</div></div>
          <button ref={trigger} disabled={!ready || status === 'flying' || spinning} onClick={fly} className="dp-fly">{spinning ? 'Drum is turning…' : status === 'flying' ? 'Tickets in flight…' : `Fly ${quantity} ${quantity === 1 ? 'ticket' : 'tickets'}`}<ArrowRight size={25} /></button>
          <div className="dp-feedback" role="status" aria-live="polite" aria-atomic="true">{spinning ? <><span className="dp-feedback-dot" />{paused ? 'Paused · resume to continue' : 'Two turns, then ready for more.'}</> : status === 'flying' ? <><span className="dp-feedback-dot" />{paused ? 'Paused · resume to continue' : 'On their way to the drum…'}</> : status === 'landed' ? <><span className="dp-feedback-dot" />{arrived} {arrived === 1 ? 'ticket has' : 'tickets have'} landed. Play it again.</> : 'Preview only. No tickets are purchased.'}</div>
        </div>
        <div className="dp-tools">
          <button disabled={!ready} aria-label={paused ? 'Resume animation' : 'Pause animation'} aria-pressed={paused} onClick={() => { const next = !paused; engine.current?.setPaused(next); setPaused(next); }}>{paused ? <Play size={17} /> : <Pause size={17} />}<span>{paused ? 'Resume' : 'Pause'}</span></button>
          <button disabled={!ready} onClick={reset}><ArrowCounterClockwise size={17} /><span>Reset view</span></button>
          <label><span className="dp-sr-only">Animation quality</span><select value={quality} disabled={!ready} onChange={e => { const next = e.target.value as Quality; setQuality(next); engine.current?.setQuality(next); }}><option value="auto">Auto quality</option><option value="high">High quality</option><option value="low">Light quality</option></select></label>
        </div>
      </section>
      <section className="dp-notes" aria-label="About this preview"><p><span>01</span>Real depth. Every little turn.</p><p><span>02</span>Tickets land, tumble and settle.</p><p><span>03</span>One daily draw. Equal chances per ticket.</p></section>
    </main>
    <footer className="dp-footer"><span>PLAYPOT · MOTION STUDY</span><span>An interactive preview. All amounts are simulated.</span><Link href="/">Explore Playpot <ArrowRight size={16} /></Link></footer>
  </div>;
}
