'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';

const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const subscribeMotion = (callback: () => void) => { const query = window.matchMedia(MOTION_QUERY); query.addEventListener('change', callback); return () => query.removeEventListener('change', callback); };
const reducedSnapshot = () => window.matchMedia(MOTION_QUERY).matches;
const serverSnapshot = () => true;

const stages = [
  { title: 'Real revenue', short: 'Revenue', note: 'It begins with something useful.', body: 'Apps in the ecosystem generate real revenue through real activity. An agreed contribution begins the cycle.', label: 'Activity becomes contribution', x: 132, y: 232 },
  { title: 'External assets', short: 'Assets', note: 'Give the kingdom a foundation.', body: 'After applicable costs, obligations and buffers, contributions can be converted into tokenized stocks, ETH and approved fundamental crypto assets under the reserve policy.', label: 'Revenue becomes external reserves', x: 304, y: 104 },
  { title: 'Protocols-Owned Liquidity', short: 'Shared reserve', note: 'Many apps. One shared foundation.', body: 'The ecosystem builds a shared, protocol-owned external reserve. This is capital held for the ecosystem, rather than a POT/ETH trading pool.', label: 'A shared reserve across protocols', x: 592, y: 104 },
  { title: 'Real + Fair Proof of Liquidity', short: 'Proof of contribution', note: 'Recognize what people contribute.', body: 'Verified contribution can qualify for bounded POT incentives from a reserved, pre-minted allocation. Rules and available inventory limit every release.', label: 'Verified contribution → bounded incentives', x: 765, y: 232 },
  { title: 'More productive activity', short: 'Activity', note: 'The next chapter starts with the apps.', body: 'Participation and useful applications bring activity back into the ecosystem. New real revenue can begin the cycle again.', label: 'Participation returns to the ecosystem', x: 448, y: 407 },
] as const;

const stageControls = ['Revenue', 'Assets', 'Reserve', 'Rewards', 'Activity'] as const;

function StageDrawing({ index }: { index: number }) {
  if (index === 0) return <g><ellipse cy="13" rx="26" ry="8" /><path d="M-26-3v16M26-3v16M-26 5c10 11 42 11 52 0" /><ellipse cy="-3" rx="26" ry="8" /><path d="M-18-17v13M18-17v13" /><ellipse cy="-17" rx="18" ry="6" /><path d="M0-22v10m-5-7h10" /></g>;
  if (index === 1) return <g><path d="m0-31 20 29L0 11-20-2Zm0 5V8m-19-9L0-9l19 8M-18 8 0 31 18 8 0 18Z" /><path d="M-36 21h9m54 0h9M-31 12v18m62-18v18" /></g>;
  if (index === 2) return <g><path d="m-34-14 34-19 34 19ZM-30-8h60M-32 27h64M-37 33h74M-27-8v35m14-35v35M-7-8v35M7-8v35M13-8v35M27-8v35" /><circle cy="-20" r="3" /></g>;
  if (index === 3) return <g><path d="M0-32 26-22v25c0 16-26 30-26 30S-26 19-26 3v-25Z" /><path d="m-12-1 9 9L14-11M-18-17l18-7 18 7M-14 20l14 8 14-8" /><circle cx="0" cy="-1" r="19" /></g>;
  return <g><path d="M-31 29h62M-24 29V-7l12-11L0-7v36M0 29V-1l12-11L24-1v30M-30-7l18-17L6-7M-8 29V13h-8v16M8 8h8v8M-17-5h9v8" /><path d="M-7-33v-13l14 5-14 5M-32 14h-10m5-5v10M35-11h9m-4-5v10" /></g>;
}

export function Mechanism() {
  const reducedMotion = useSyncExternalStore(subscribeMotion, reducedSnapshot, serverSnapshot);
  const [selected, setSelected] = useState(0);
  const [paused, setPaused] = useState(false);
  const playing = !paused && !reducedMotion;
  useEffect(() => {
    if (!playing) return;
    const interval = window.setInterval(() => { if (!document.hidden) setSelected(value => (value + 1) % stages.length); }, 6500);
    return () => window.clearInterval(interval);
  }, [playing]);
  const stage = stages[selected];
  return <div className={`mechanism-experience${playing ? ' is-playing' : ' is-paused'}`}>
    <div className="mechanism-drawing">
      <div className="mechanism-topline"><span>THE PLAYPOT CYCLE</span><button type="button" onClick={() => setPaused(value => !value)} disabled={reducedMotion} aria-label={reducedMotion ? 'Animation off: reduced motion preference' : playing ? 'Pause mechanism animation' : 'Play mechanism animation'}><span aria-hidden="true">{playing ? 'Ⅱ' : '▷'}</span>{reducedMotion ? 'Reduced motion' : playing ? 'Pause' : 'Play'}</button></div>
      <svg className="kingdom-map" viewBox="0 0 900 500" fill="none" aria-hidden="true">
        <defs><radialGradient id="map-glow"><stop stopColor="#bb9656" stopOpacity=".14" /><stop offset="1" stopColor="#bb9656" stopOpacity="0" /></radialGradient></defs>
        <ellipse cx="450" cy="247" rx="380" ry="220" fill="url(#map-glow)" />
        <ellipse cx="450" cy="245" rx="333" ry="157" className="map-orbit" /><ellipse cx="450" cy="245" rx="355" ry="178" className="map-orbit faint" />
        <path className="map-route" d="M145 208Q185 120 266 107M342 104H554M630 107Q712 119 751 208M743 271Q680 385 488 404M409 404Q222 386 155 271" />
        <path className="map-route moving-route" d="M145 208Q185 120 266 107M342 104H554M630 107Q712 119 751 208M743 271Q680 385 488 404M409 404Q222 386 155 271" />
        <g className="map-center" transform="translate(450 253)"><path d="M-94 54h188M-81 44h162M-60 44v-61h31v61M29 44v-61h31v61M-30 44v-83h60v83M-38-39l38-31 38 31M-64-17l20-19 20 19M24-17l20-19 20 19M-8-70v-22l25 8-25 8M-48-9v11m0 8v11M48-9v11m0 8v11M-14-26v14m28-14v14M-14-5V9M14-5V9M-10 44V25a10 10 0 0 1 20 0v19" /><path d="M-74 44v-9m148 9v-9M-91 54v-8m182 8v-8M-20 54v-9m40 9v-9" /><path d="M-126 20h12m-6-6v12M114-13h12m-6-6v12" /><text x="0" y="82" textAnchor="middle">THE KINGDOM</text></g>
        {stages.map((item, index) => <g key={item.short} transform={`translate(${item.x} ${item.y})`} className={`map-stage${selected === index ? ' selected' : ''}`}><circle className="map-node-halo" r="57" /><circle className="map-node" r="46" /><StageDrawing index={index} /><text y="73" textAnchor="middle">{String(index + 1).padStart(2, '0')} · {item.short}</text></g>)}
      </svg>
      <div className="mechanism-tabs" role="group" aria-label="Explore the five stages">{stages.map((item, index) => <button type="button" key={item.short} aria-label={`${stageControls[index]}: ${item.title}`} aria-pressed={selected === index} aria-controls="mechanism-description" onClick={() => { setSelected(index); setPaused(true); }}><span>{String(index + 1).padStart(2, '0')}</span>{stageControls[index]}</button>)}</div>
    </div>
    <div className="mechanism-description" id="mechanism-description" aria-live={playing ? 'off' : 'polite'}><div className="mechanism-number" aria-hidden="true">0{selected + 1}</div><div className="mechanism-copy"><p className="public-eyebrow">{stage.note}</p><h3>{stage.title}</h3><p>{stage.body}</p><span className="mechanism-result">{stage.label}</span></div></div>
  </div>;
}
