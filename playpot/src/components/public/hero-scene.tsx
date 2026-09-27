'use client';

import Image from 'next/image';
import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { FIREFLIES, HERO_LIGHTS, approach, pointerTarget } from './hero-atmosphere';
import { useReducedMotion } from './use-reduced-motion';
import './hero.css';

const EASE = 0.06;
const MOTION_VARIABLES = ['--hx', '--hy', '--sy'] as const;

const cssVariables = (values: Record<string, number>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [`--${name}`, value])) as CSSProperties;

/**
 * Feeds the pointer (mouse only) and scroll position into CSS variables that the painting, mist and fireflies
 * turn into depth. Frames run only while the hero is on screen and the pointer easing is unsettled.
 */
function useHeroParallax(ref: RefObject<HTMLDivElement | null>, disabled: boolean) {
  useEffect(() => {
    const art = ref.current;
    if (!art || disabled) return;
    let target = { x: 0, y: 0 };
    let current = { x: 0, y: 0 };
    let visible = true;
    let frame = 0;
    const render = () => {
      frame = 0;
      // Read layout before writing styles, so each frame costs one style pass rather than a forced one.
      const scroll = Math.min(window.scrollY, art.offsetHeight);
      current = { x: approach(current.x, target.x, EASE), y: approach(current.y, target.y, EASE) };
      art.style.setProperty('--hx', current.x.toFixed(4));
      art.style.setProperty('--hy', current.y.toFixed(4));
      art.style.setProperty('--sy', scroll.toFixed(1));
      if (visible && (current.x !== target.x || current.y !== target.y)) frame = requestAnimationFrame(render);
    };
    const schedule = () => { if (visible && !frame) frame = requestAnimationFrame(render); };
    const onPointer = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      target = pointerTarget(event.clientX, event.clientY, window.innerWidth, window.innerHeight);
      schedule();
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; schedule(); });
    observer.observe(art);
    window.addEventListener('pointermove', onPointer, { passive: true });
    window.addEventListener('scroll', schedule, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onPointer);
      window.removeEventListener('scroll', schedule);
      MOTION_VARIABLES.forEach(name => art.style.removeProperty(name));
    };
  }, [ref, disabled]);
}

export function HeroScene() {
  const reducedMotion = useReducedMotion();
  const artRef = useRef<HTMLDivElement>(null);
  useHeroParallax(artRef, reducedMotion);
  return <div className="hero-art" ref={artRef}>
    <div className="hero-scene">
      <Image src="/playpot/kingdom-journey.webp" fill sizes="(max-width: 760px) 150vw, 80vw" preload alt="An engraved mountain kingdom with a moonlit citadel, forest paths, bridges and a winding river." />
      <div className="hero-lights" aria-hidden="true">{HERO_LIGHTS.map(light => <i key={`${light.x}-${light.y}`} className={`hero-light light-${light.kind}`} style={cssVariables({ x: light.x, y: light.y, s: light.size, d: light.duration, delay: light.delay })} />)}</div>
    </div>
    <div className="hero-mist mist-one" aria-hidden="true" />
    <div className="hero-mist mist-two" aria-hidden="true" />
    <div className="hero-fireflies" aria-hidden="true">{FIREFLIES.map(firefly => <i key={`${firefly.x}-${firefly.y}`} className="hero-firefly" style={cssVariables({ x: firefly.x, y: firefly.y, dx: firefly.dx, dy: firefly.dy, d: firefly.duration, delay: firefly.delay })} />)}</div>
  </div>;
}
