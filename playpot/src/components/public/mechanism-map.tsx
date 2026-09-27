import type { CSSProperties } from 'react';
import type { RouteState } from './mechanism-progress';
import { pointOnSegment, routeSegments, segmentPath } from './mechanism-route';
import { stageNumber, stages } from './mechanism-stages';

export type DrawPhase = 'static' | 'hidden' | 'drawn';

const DRAW_CLASS: Record<DrawPhase, string> = { static: 'draw-static', hidden: 'draw-hidden', drawn: 'draw-in' };
const VIEW = { width: 900, height: 500 } as const;
const CITADEL = { x: 450, y: 253 } as const;
/** Labels sit just below each node's halo, in map units. */
const LABEL_DROP = 60;

/** Places an HTML label at a point on the map, so it keeps the type scale however wide the map is drawn. */
const at = (x: number, y: number, index: number) => ({ left: `${(x / VIEW.width) * 100}%`, top: `${(y / VIEW.height) * 100}%`, '--i': index }) as CSSProperties;

/** A stroke normalised to length 1, so any line can be drawn in with the same dash offset. */
function Line({ d, className }: { d: string; className?: string }) {
  return <path d={d} pathLength={1} className={className} />;
}

function StageDrawing({ index }: { index: number }) {
  if (index === 0) return <g><Line d="M-26 13a26 8 0 1 0 52 0a26 8 0 1 0-52 0" /><Line d="M-26-3v16M26-3v16M-26 5c10 11 42 11 52 0" /><Line d="M-26-3a26 8 0 1 0 52 0a26 8 0 1 0-52 0" /><Line d="M-18-17v13M18-17v13" /><Line d="M-18-17a18 6 0 1 0 36 0a18 6 0 1 0-36 0" /><Line d="M0-22v10m-5-7h10" /></g>;
  if (index === 1) return <g><Line d="m0-31 20 29L0 11-20-2Zm0 5V8m-19-9L0-9l19 8M-18 8 0 31 18 8 0 18Z" /><Line d="M-36 21h9m54 0h9M-31 12v18m62-18v18" /></g>;
  if (index === 2) return <g><Line d="m-34-14 34-19 34 19ZM-30-8h60M-32 27h64M-37 33h74M-27-8v35m14-35v35M-7-8v35M7-8v35M13-8v35M27-8v35" /><Line d="M-3-20a3 3 0 1 0 6 0a3 3 0 1 0-6 0" /></g>;
  if (index === 3) return <g><Line d="M0-32 26-22v25c0 16-26 30-26 30S-26 19-26 3v-25Z" /><Line d="m-12-1 9 9L14-11M-18-17l18-7 18 7M-14 20l14 8 14-8" /><Line d="M-19-1a19 19 0 1 0 38 0a19 19 0 1 0-38 0" /></g>;
  return <g><Line d="M-31 29h62M-24 29V-7l12-11L0-7v36M0 29V-1l12-11L24-1v30M-30-7l18-17L6-7M-8 29V13h-8v16M8 8h8v8M-17-5h9v8" /><Line d="M-7-33v-13l14 5-14 5M-32 14h-10m5-5v10M35-11h9m-4-5v10" /></g>;
}

/** The kingdom at the centre of the loop. Its windows light when the coin completes a full cycle. */
function Citadel() {
  return <g className="map-center" transform={`translate(${CITADEL.x} ${CITADEL.y})`} style={{ '--i': stages.length } as CSSProperties}>
    <ellipse className="citadel-glow" rx="150" ry="105" fill="url(#citadel-glow)" />
    <g className="citadel-lights"><rect x="-50" y="-9" width="4" height="11" /><rect x="-50" y="10" width="4" height="11" /><rect x="46" y="-9" width="4" height="11" /><rect x="46" y="10" width="4" height="11" /><rect x="-16" y="-26" width="4" height="14" /><rect x="12" y="-26" width="4" height="14" /><rect x="-16" y="-5" width="4" height="14" /><rect x="12" y="-5" width="4" height="14" /><path d="M-10 44V25a10 10 0 0 1 20 0v19Z" /></g>
    <Line d="M-94 54h188M-81 44h162M-60 44v-61h31v61M29 44v-61h31v61M-30 44v-83h60v83M-38-39l38-31 38 31M-64-17l20-19 20 19M24-17l20-19 20 19M-8-70v-22M-48-9v11m0 8v11M48-9v11m0 8v11M-14-26v14m28-14v14M-14-5V9M14-5V9M-10 44V25a10 10 0 0 1 20 0v19" />
    <Line className="citadel-flag" d="M-8-92l25 8-25 8" />
    <Line d="M-74 44v-9m148 9v-9M-91 54v-8m182 8v-8M-20 54v-9m40 9v-9" />
    <Line d="M-126 20h12m-6-6v12M114-13h12m-6-6v12" />
  </g>;
}

export function MechanismMap({ route, draw }: { route: RouteState; draw: DrawPhase }) {
  const coin = pointOnSegment(routeSegments[route.segment], route.travel);
  return <div className={`map-canvas ${DRAW_CLASS[draw]}`}>
    <svg className="kingdom-map" viewBox={`0 0 ${VIEW.width} ${VIEW.height}`} fill="none" aria-hidden="true">
      <defs>
        <radialGradient id="map-glow"><stop stopColor="#bb9656" stopOpacity=".14" /><stop offset="1" stopColor="#bb9656" stopOpacity="0" /></radialGradient>
        <radialGradient id="coin-glow"><stop stopColor="#f3dfae" stopOpacity=".6" /><stop offset="1" stopColor="#c5a36b" stopOpacity="0" /></radialGradient>
        <radialGradient id="citadel-glow"><stop stopColor="#e9c77f" stopOpacity=".32" /><stop offset="1" stopColor="#c5a36b" stopOpacity="0" /></radialGradient>
      </defs>
      <ellipse cx="450" cy="247" rx="380" ry="220" fill="url(#map-glow)" />
      <ellipse cx="450" cy="245" rx="333" ry="157" className="map-orbit" /><ellipse cx="450" cy="245" rx="355" ry="178" className="map-orbit faint" />
      <g className="map-routes">{routeSegments.map((segment, index) => <path key={index} className="map-route" d={segmentPath(segment)} />)}</g>
      <g className="map-trail">{routeSegments.map((segment, index) => <g key={index}><path className="map-trail-glow" d={segmentPath(segment)} pathLength={1} strokeDashoffset={1 - route.fills[index]} /><path className="map-trail-line" d={segmentPath(segment)} pathLength={1} strokeDashoffset={1 - route.fills[index]} /></g>)}</g>
      <Citadel />
      <g className="map-coin" transform={`translate(${coin.x.toFixed(1)} ${coin.y.toFixed(1)})`}><circle r="24" fill="url(#coin-glow)" /><circle className="coin-face" r="8" /><circle className="coin-rim" r="4.5" /></g>
      {stages.map((stage, index) => {
        const state = `${route.stage === index ? ' selected' : ''}${route.complete || index <= route.stage ? ' visited' : ''}`;
        return <g key={stage.short} transform={`translate(${stage.x} ${stage.y})`} className={`map-stage${state}`} style={{ '--i': index } as CSSProperties}>
          <circle className="map-node-halo" r="57" /><circle className="map-node" r="46" /><StageDrawing index={index} />
        </g>;
      })}
    </svg>
    <div className="map-labels" aria-hidden="true">
      {stages.map((stage, index) => <span key={stage.tab} className={`map-label${route.stage === index ? ' selected' : ''}`} style={at(stage.x, stage.y + LABEL_DROP, index)}>{stageNumber(index)} · {stage.tab}</span>)}
      <span className="map-label map-label-center" style={at(CITADEL.x, CITADEL.y + LABEL_DROP, stages.length)}>The kingdom</span>
    </div>
  </div>;
}
