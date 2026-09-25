/**
 * Static SVG charts for the ledger pages, drawn on the server: single-series lime on a grey track, thin marks,
 * solid hairline grid, labels in text tokens. Geometry uses plain numbers; every displayed figure is a string
 * the caller formatted from the ledger, so nothing here rounds an amount.
 */

const RING_R = 28;
const RING_C = 2 * Math.PI * RING_R;

function clamp(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** A ratio against a limit; `second` is a hatched part of the same measure (reserved next to released). */
export function Meter({ fraction, second = 0, thick = false, className = '' }: { fraction: number; second?: number; thick?: boolean; className?: string }) {
  const first = clamp(fraction);
  const more = clamp(second);
  return <div className={`meter${thick ? ' thick' : ''} ${className}`.trim()} aria-hidden="true">
    {first > 0 && <i style={{ width: `${(first * 100).toFixed(2)}%` }} />}
    {more > 0 && <i className="second" style={{ left: `${(first * 100).toFixed(2)}%`, width: `${(more * 100).toFixed(2)}%` }} />}
  </div>;
}

/** Epoch progress as a 4px ring with the fraction written inside. */
export function Ring({ fraction, text, label }: { fraction: number; text: string; label: string }) {
  const dash = (clamp(fraction) * RING_C).toFixed(2);
  return <svg className="ring" viewBox="0 0 72 72" role="img" aria-label={label}>
    <circle className="ring-track" cx="36" cy="36" r={RING_R} />
    <circle className="ring-fill" cx="36" cy="36" r={RING_R} strokeDasharray={`${dash} ${RING_C.toFixed(2)}`} transform="rotate(-90 36 36)" />
    <text className="label strong" x="36" y="40" textAnchor="middle" style={{ fontSize: 12 }}>{text}</text>
  </svg>;
}

/** Round a maximum up to a clean tick ceiling (1, 2, 2.5, 5 × 10^n) and split it into four gridlines. */
function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const power = Math.pow(10, Math.floor(Math.log10(max)));
  const unit = max / power;
  const step = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10;
  return step * power;
}

/** Grid divisions that keep every tick a whole number: four when the maximum splits into four, else two. */
function divisions(max: number): number {
  return max >= 4 && Number.isInteger(max / 4) ? 4 : 2;
}

function tick(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: value < 10 ? 2 : 0 });
}

export type Column = Readonly<{ label: string; value: number; display: string; partial?: boolean; tip?: string }>;

/** Width of a label in chart units: IBM Plex Mono advances 0.6em, at the 11-unit label size. */
const labelWidth = (text: string) => text.length * 6.6;

/**
 * Columns for one measure across epochs; the open period is drawn at 42% and labelled. Bars narrow with the count,
 * epoch labels shorten to the number when a slot is too narrow for "Epoch N", and value labels stay inside the plot.
 */
export function Columns({ columns, ariaLabel, emptyText = 'Nothing recorded yet.' }: { columns: readonly Column[]; ariaLabel: string; emptyText?: string }) {
  if (columns.length === 0) return <p className="empty">{emptyText}</p>;
  const max = niceMax(Math.max(...columns.map(column => column.value)));
  const W = 560, H = 200, top = 20, base = 160, left = 40, right = 550;
  const slot = (right - left) / columns.length;
  const half = Math.min(12, slot * 0.32);
  const compact = slot < 64;
  const largest = columns.reduce((best, column, index) => (column.value > columns[best].value ? index : best), 0);
  const partialIndex = columns.findIndex(column => column.partial);
  const valueText = (column: Column) => (column.partial ? `${column.display} · to date` : column.display);
  // Two value labels only when they cannot touch: the largest column's and the open period's.
  const bothLabelled = partialIndex >= 0 && partialIndex !== largest && Math.abs(partialIndex - largest) * slot > (labelWidth(valueText(columns[largest])) + labelWidth(valueText(columns[partialIndex]))) / 2 + 8;
  const placeLabel = (cx: number, text: string) => {
    const w = labelWidth(text);
    if (cx - w / 2 < left) return { x: Math.max(left, cx - half), anchor: 'start' as const };
    if (cx + w / 2 > W - 2) return { x: Math.min(W - 2, cx + half), anchor: 'end' as const };
    return { x: cx, anchor: 'middle' as const };
  };
  return <svg className="viz" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel}>
    {Array.from({ length: divisions(max) }, (_, i) => { const n = divisions(max); const y = top + i * ((base - top) / n); return <g key={i}><line className="grid" x1={left} y1={y} x2={right} y2={y} /><text className="axis-text" x={left - 6} y={y + 4} textAnchor="end">{tick(max * (1 - i / n))}</text></g>; })}
    <line className="axis" x1={left} y1={base} x2={right} y2={base} /><text className="axis-text" x={left - 6} y={base + 4} textAnchor="end">0</text>
    {compact && <text className="axis-text" x={left - 6} y={base + 22} textAnchor="end">Epoch</text>}
    {columns.map((column, index) => {
      const cx = left + slot * (index + 0.5);
      const height = Math.max(2, (base - top) * clamp(column.value / max));
      const y = base - height;
      const r = Math.min(4, half / 2);
      const d = `M${(cx - half).toFixed(2)},${base} V${(y + r).toFixed(2)} Q${(cx - half).toFixed(2)},${y.toFixed(2)} ${(cx - half + r).toFixed(2)},${y.toFixed(2)} H${(cx + half - r).toFixed(2)} Q${(cx + half).toFixed(2)},${y.toFixed(2)} ${(cx + half).toFixed(2)},${(y + r).toFixed(2)} V${base} Z`;
      const labelled = index === largest || (column.partial && (bothLabelled || largest === index));
      const text = valueText(column);
      const place = placeLabel(cx, text);
      const epoch = compact ? column.label.replace(/^Epoch /, '') : `${column.label}${column.partial ? ' · open' : ''}`;
      return <g key={column.label}>
        <path className={`bar${column.partial ? ' partial' : ''}`} d={d}><title>{column.tip ?? `${column.display} · ${column.label}`}</title></path>
        {labelled && <text className={`label${index === largest && !column.partial ? ' strong' : ''}`} x={place.x} y={Math.max(12, y - 8)} textAnchor={place.anchor}>{text}</text>}
        <text className="axis-text" x={cx} y={base + 22} textAnchor="middle">{epoch}</text>
      </g>;
    })}
  </svg>;
}

/** Tiny columns inside a console cell. */
export function Sparkbars({ values, partialLast = false, ariaLabel }: { values: readonly number[]; partialLast?: boolean; ariaLabel: string }) {
  if (values.length === 0) return null;
  const max = Math.max(...values, 1);
  const W = 200, H = 22;
  // The gap shrinks with the count so a bar never gets a width of zero or less.
  const gap = Math.min(8, (W / values.length) * 0.35);
  const width = (W - gap * (values.length - 1)) / values.length;
  return <svg className="viz spark" viewBox={`0 0 ${W} ${H}`} style={{ display: 'block', width: '100%', height: 22, marginTop: 14 }} role="img" aria-label={ariaLabel}>
    {values.map((value, index) => { const h = Math.max(1.5, H * clamp(value / max)); return <rect key={index} className={`bar${partialLast && index === values.length - 1 ? ' partial' : ''}`} x={(index * (width + gap)).toFixed(2)} y={(H - h).toFixed(2)} width={width.toFixed(2)} height={h.toFixed(2)} />; })}
  </svg>;
}

export type TrendPoint = Readonly<{ x: number; value: number; label: string; display: string }>;
export type TrendMark = Readonly<{ x: number; text: string; anchor?: 'start' | 'middle' | 'end' }>;

/** A cumulative line with a 10% wash, an end marker and the end value labelled; x in [0, 1]. */
export function Trend({ points, marks, ariaLabel, emptyText = 'Nothing recorded yet.' }: { points: readonly TrendPoint[]; marks: readonly TrendMark[]; ariaLabel: string; emptyText?: string }) {
  if (points.length === 0) return <p className="empty">{emptyText}</p>;
  const W = 560, top = 20, base = 180;
  const max = niceMax(Math.max(...points.map(point => point.value)));
  const xy = points.map(point => [clamp(point.x) * W, base - (base - top) * clamp(point.value / max)] as const);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [endX, endY] = xy[xy.length - 1];
  const last = points[points.length - 1];
  return <svg className="viz" viewBox={`0 0 ${W} 200`} role="img" aria-label={ariaLabel}>
    {[0, 1, 2, 3].map(i => { const y = top + i * ((base - top) / 4); return <g key={i}><line className="grid" x1="0" y1={y} x2={W} y2={y} /><text className="axis-text" x="4" y={y - 4}>{tick(max * (1 - i / 4))}</text></g>; })}
    <line className="axis" x1="0" y1={base} x2={W} y2={base} />
    {marks.map(mark => <line key={`g${mark.x}`} className="grid" x1={(clamp(mark.x) * W).toFixed(1)} y1={top} x2={(clamp(mark.x) * W).toFixed(1)} y2={base} />)}
    <path className="area" d={`${line} L${endX.toFixed(1)},${base} L${xy[0][0].toFixed(1)},${base} Z`} />
    <path className="line" d={line} />
    {xy.map(([x, y], i) => <circle key={i} className="hit-dot" cx={x.toFixed(1)} cy={y.toFixed(1)} r="8"><title>{`${points[i].display} · ${points[i].label}`}</title></circle>)}
    <circle className="marker" cx={endX.toFixed(1)} cy={endY.toFixed(1)} r="4" />
    <text className="label strong" x={(endX - 8).toFixed(1)} y={(endY - 10).toFixed(1)} textAnchor="end">{last.display}</text>
    {marks.map(mark => <text key={`t${mark.x}`} className="axis-text" x={(clamp(mark.x) * W).toFixed(1)} y="196" textAnchor={mark.anchor ?? 'middle'}>{mark.text}</text>)}
  </svg>;
}

/** A step line for a value that changes at discrete epochs (seats maturing); simulated until stage 2. */
export function StepLine({ steps, maxEpoch, ariaLabel, topLabel }: { steps: readonly Readonly<{ epoch: number; value: number; label: string }>[]; maxEpoch: number; ariaLabel: string; topLabel: string }) {
  const W = 560, left = 20, right = 540, top = 30, base = 130;
  const max = Math.max(...steps.map(step => step.value), 1);
  const x = (epoch: number) => left + (right - left) * ((epoch - 1) / Math.max(1, maxEpoch - 1));
  const y = (value: number) => base - (base - top) * clamp(value / max);
  let path = `M${left},${base}`;
  let current = 0;
  for (const step of [...steps].sort((a, b) => a.epoch - b.epoch)) { path += ` H${x(step.epoch).toFixed(1)} V${y(step.value + current).toFixed(1)}`; current += step.value; }
  path += ` H${right}`;
  return <svg className="viz" viewBox={`0 0 ${W} 160`} role="img" aria-label={ariaLabel}>
    <line className="grid" x1={left} y1={top} x2={right} y2={top} /><line className="grid" x1={left} y1={(top + base) / 2} x2={right} y2={(top + base) / 2} /><line className="axis" x1={left} y1={base} x2={right} y2={base} />
    <text className="axis-text" x={left + 4} y={top - 4}>{topLabel}</text>
    <path className="step" d={path} />
    {steps.map(step => <g key={step.epoch}><circle className="marker" cx={x(step.epoch).toFixed(1)} cy={y(step.value).toFixed(1)} r="4"><title>{step.label}</title></circle><text className="label strong" x={(x(step.epoch) + (x(step.epoch) > W / 2 ? -8 : 8)).toFixed(1)} y={(y(step.value) + 22).toFixed(1)} textAnchor={x(step.epoch) > W / 2 ? 'end' : 'start'}>{step.label}</text></g>)}
    <text className="axis-text" x={left} y="150">Epoch 1</text><text className="axis-text" x={right} y="150" textAnchor="end">Epoch {maxEpoch}</text>
  </svg>;
}
