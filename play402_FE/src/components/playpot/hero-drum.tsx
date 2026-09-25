'use client';

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { DrumExperience } from '@/components/drum-3d/scene';
import '@/components/drum-3d/scene.css';

export type HeroDrumStatus = 'loading' | 'ready' | 'flying' | 'landed' | 'error';
export type HeroDrumHandle = { fly: (quantity: number, from: DOMRect) => boolean };
type Props = {
  ref?: Ref<HeroDrumHandle>;
  /** The button tickets take off from; the scene re-reads it while a flight is active. */
  flightSource: () => DOMRect | null | undefined;
  onStatus?: (status: HeroDrumStatus) => void;
};

/** Mirrors MAX_FLIGHT in drum-3d/physics without pulling the physics runtime into the page bundle. Larger entries show 25 tickets in flight. */
const FLIGHT_LIMIT = 25;

function saveData() { return Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData); }

/** The homepage raffle drum: the delivered three-dimensional scene mounted behind the hero copy. A light loading note stands in until the first frame; nothing else is drawn when the runtime cannot start. */
export default function HeroDrum({ ref, flightSource, onStatus }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<DrumExperience | null>(null);
  const reduced = useRef(false);
  const source = useRef(flightSource);
  const report = useRef(onStatus);
  const [status, setStatus] = useState<HeroDrumStatus>('loading');
  useEffect(() => { source.current = flightSource; report.current = onStatus; });
  useEffect(() => {
    // A data-saver preference skips the runtime, which is several megabytes.
    if (saveData()) { setStatus('error'); return; }
    let cancelled = false;
    let experience: DrumExperience | undefined;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const onPreference = () => { reduced.current = media.matches; experience?.setReducedMotion(media.matches); };
    const update = (next: HeroDrumStatus) => { if (cancelled) return; setStatus(next); report.current?.(next); };
    import('@/components/drum-3d/scene').then(async ({ createDrumExperience }) => {
      if (cancelled || !host.current) return;
      experience = await createDrumExperience(host.current, {
        onReady: () => update('ready'),
        onArrive: () => {},
        onComplete: () => update('landed'),
        onError: () => update('error'),
        onSpinChange: () => {},
        flightSource: () => source.current(),
      });
      if (cancelled) { experience.dispose(); return; }
      engine.current = experience;
      onPreference();
    }).catch((error: unknown) => { console.error('Homepage drum scene failed to start', error); update('error'); });
    media.addEventListener('change', onPreference);
    return () => { cancelled = true; media.removeEventListener('change', onPreference); engine.current = null; experience?.dispose(); };
  }, []);
  useImperativeHandle(ref, () => ({
    fly(quantity, from) {
      if (!engine.current?.fly(Math.min(quantity, FLIGHT_LIMIT), from)) return false;
      setStatus('flying'); report.current?.('flying');
      // Bring the drum on screen when the launch button sits below it (mobile, or a scrolled desktop page).
      host.current?.scrollIntoView({ block: 'nearest', behavior: reduced.current ? 'auto' : 'smooth' });
      return true;
    },
  }), []);
  const live = status !== 'loading' && status !== 'error';
  return <div className={`pp-drum-stage${live ? ' is-live' : ''}`} data-state={status}>
    <div className="pp-drum-host" ref={host}>
      {status === 'loading' && <div className="pp-drum-loading" role="status"><span className="pp-drum-loader" />Setting the scene…</div>}
    </div>
  </div>;
}
