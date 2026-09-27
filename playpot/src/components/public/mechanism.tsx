'use client';

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { MechanismMap, type DrawPhase } from './mechanism-map';
import { readingLine, routeState, scrollDeltaForStage, storyProgress } from './mechanism-progress';
import { stageNumber, stages } from './mechanism-stages';
import { useReducedMotion } from './use-reduced-motion';
import './mechanism.css';

const PRECISION = 2000;
const DRAW_THRESHOLD = 0.3;

/**
 * Where the steps sit relative to the reader. With `settled`, a stacked map is measured at its sticky
 * position, which is where it will be once a stage button has scrolled the page.
 */
function measure(map: HTMLElement, list: HTMLElement, settled = false) {
  const mapBox = map.getBoundingClientRect();
  const steps = Array.from(list.children, step => { const { top, bottom } = step.getBoundingClientRect(); return { top, bottom }; });
  const bottom = settled ? (parseFloat(getComputedStyle(map).top) || 0) + mapBox.height : mapBox.bottom;
  const line = readingLine(window.innerHeight, { left: mapBox.left, right: mapBox.right, bottom }, list.getBoundingClientRect());
  return { line, steps };
}

/** Scroll position drives the story; there is no timer. */
function useStoryProgress(map: RefObject<HTMLDivElement | null>, steps: RefObject<HTMLOListElement | null>) {
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const layout = map.current && steps.current ? measure(map.current, steps.current) : null;
      if (layout) setProgress(Math.round(storyProgress(layout.line, layout.steps) * PRECISION) / PRECISION);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); };
  }, [map, steps]);
  return progress;
}

/** Draws the map's line work in the first time it scrolls into view. A map already on screen stays as it is. */
function useDrawIn(map: RefObject<HTMLDivElement | null>, reducedMotion: boolean): DrawPhase {
  const [phase, setPhase] = useState<DrawPhase>('static');
  useEffect(() => {
    const target = map.current;
    if (!target || reducedMotion) return;
    let initial = true;
    const observer = new IntersectionObserver(([entry]) => {
      const visible = entry.intersectionRatio >= DRAW_THRESHOLD;
      if (initial) { initial = false; if (visible) observer.disconnect(); else setPhase('hidden'); return; }
      if (visible) { setPhase('drawn'); observer.disconnect(); }
    }, { threshold: [0, DRAW_THRESHOLD] });
    observer.observe(target);
    return () => observer.disconnect();
  }, [map, reducedMotion]);
  return reducedMotion ? 'static' : phase;
}

export function Mechanism() {
  const reducedMotion = useReducedMotion();
  const mapRef = useRef<HTMLDivElement>(null);
  const stepsRef = useRef<HTMLOListElement>(null);
  const progress = useStoryProgress(mapRef, stepsRef);
  const draw = useDrawIn(mapRef, reducedMotion);
  const route = routeState(progress, stages.length, reducedMotion);

  const goTo = (index: number) => {
    const layout = mapRef.current && stepsRef.current ? measure(mapRef.current, stepsRef.current, true) : null;
    if (layout?.steps[index]) window.scrollBy({ top: scrollDeltaForStage(index, layout.line, layout.steps), behavior: reducedMotion ? 'auto' : 'smooth' });
  };

  return <div className={`mechanism-story${route.complete ? ' is-complete' : ''}`}>
    <div className="story-map" ref={mapRef}>
      <div className="story-frame">
        <div className="mechanism-topline"><span>THE PLAYPOT CYCLE</span><span aria-hidden="true">{stageNumber(route.stage)} / {stageNumber(stages.length - 1)}</span></div>
        <MechanismMap route={route} draw={draw} />
        <div className="mechanism-tabs" role="group" aria-label="Go to a stage of the cycle">{stages.map((stage, index) => <button type="button" key={stage.tab} aria-controls={`mechanism-stage-${index + 1}`} aria-current={route.stage === index ? 'step' : undefined} style={{ '--fill': route.fills[index] } as CSSProperties} onClick={() => goTo(index)}><span>{stageNumber(index)}</span>{stage.tab}</button>)}</div>
      </div>
    </div>
    <ol className="story-steps" ref={stepsRef}>
      {stages.map((stage, index) => <li key={stage.tab} id={`mechanism-stage-${index + 1}`} className={`story-step${route.stage === index ? ' is-active' : ''}`} aria-current={route.stage === index ? 'step' : undefined}>
        <div className="story-copy"><p className="public-eyebrow"><span className="story-index">{stageNumber(index)}</span>{stage.note}</p><h3>{stage.title}</h3><p>{stage.body}</p><span className="mechanism-result">{stage.label}</span></div>
      </li>)}
    </ol>
  </div>;
}
