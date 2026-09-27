'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '../use-reduced-motion';
import type { DrumStage } from './drum-stage';
import './drum.css';

/** Start loading the 3D drum a little before it scrolls into view. */
const LOAD_MARGIN = '300px';

type Props = { className?: string; label?: string; preload?: boolean };

/**
 * The Rollpot drum as a live 3D model that turns towards the mouse. The rendered picture shows until the model has
 * drawn its first frame, and stays if WebGL is unavailable or the 3D chunk cannot load.
 */
export function DrumCanvas({ className = '', label, preload = false }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<DrumStage | null>(null);
  const reducedMotion = useReducedMotion();
  const motionRef = useRef(reducedMotion);
  const [state, setState] = useState<'picture' | 'model'>('picture');

  useEffect(() => {
    motionRef.current = reducedMotion;
    stageRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    const start = async () => {
      try {
        const { createDrumStage } = await import('./drum-stage');
        if (cancelled) return;
        stageRef.current = createDrumStage(host, {
          reducedMotion: motionRef.current,
          onReady: () => setState('model'),
          onError: () => setState('picture'),
        });
      } catch {
        // No WebGL, or the chunk failed to load: the rendered picture already shows the same drum.
        host.dataset.drum = 'picture-only';
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      void start();
    }, { rootMargin: LOAD_MARGIN });
    observer.observe(host);
    return () => {
      cancelled = true;
      observer.disconnect();
      stageRef.current?.dispose();
      stageRef.current = null;
    };
  }, []);

  return <div ref={hostRef} className={`drum-canvas${state === 'model' ? ' is-model' : ''} ${className}`} {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
    <Image className="drum-picture" src="/playpot/step-drum.png" width={1254} height={1254} sizes="(max-width: 760px) 90vw, 560px" preload={preload} alt="" />
  </div>;
}
