import { useId, useState } from "react";
export const CHART_PERIODS = ["1W", "1M", "3M", "1Y", "ALL"] as const;
export function Chart({
  values,
  compact = false,
  label = "Illustrative vault value, not historical performance",
}: {
  values: readonly number[];
  compact?: boolean;
  label?: string;
}) {
  const id = useId().replace(/:/g, "");
  const [active, setActive] = useState<number | null>(null);
  const width = 700;
  const height = compact ? 90 : 230;
  const min = Math.min(...values) * 0.985;
  const max = Math.max(...values) * 1.015;
  const point = (v: number, i: number) => [
    (i / (values.length - 1)) * width,
    height - 16 - ((v - min) / (max - min || 1)) * (height - 32),
  ];
  const points = values.map(point);
  const line = points.map((p, i) => `${i ? "L" : "M"}${p.join(",")}`).join(" ");
  const selected = active === null ? null : points[active];
  return (
    <div
      className={`chart ${compact ? "chart-compact" : ""}`}
      tabIndex={compact ? undefined : 0}
      role={compact ? undefined : "group"}
      aria-label={
        compact ? undefined : `${label}. Use arrow keys to inspect values.`
      }
      onKeyDown={(e) => {
        if (compact) return;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          e.preventDefault();
          setActive((previous) =>
            Math.max(
              0,
              Math.min(
                values.length - 1,
                (previous ?? 0) + (e.key === "ArrowRight" ? 1 : -1),
              ),
            ),
          );
        }
      }}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
        onPointerLeave={() => setActive(null)}
        onPointerMove={(e) => {
          const bounds = e.currentTarget.getBoundingClientRect();
          setActive(
            Math.round(
              Math.max(
                0,
                Math.min(1, (e.clientX - bounds.left) / bounds.width),
              ) *
                (values.length - 1),
            ),
          );
        }}
      >
        <defs>
          <linearGradient id={`fill-${id}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".13" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {!compact && (
          <>
            <path
              className="chart-grid"
              d={`M0 ${height / 3}H${width}M0 ${(height * 2) / 3}H${width}`}
            />
          </>
        )}
        <path
          d={`${line} L${width},${height} L0,${height} Z`}
          fill={`url(#fill-${id})`}
        />
        <path
          d={line}
          fill="none"
          stroke="currentColor"
          strokeWidth={compact ? 2.5 : 2.7}
          vectorEffect="non-scaling-stroke"
          strokeLinejoin="round"
        />
        {!compact && (
          <table className="sr-only">
            <caption>{label}</caption>
            <thead>
              <tr>
                <th>Example point</th>
                <th>Value index</th>
              </tr>
            </thead>
            <tbody>
              {values.map((value, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td>{value.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {selected && !compact && (
          <>
            <path
              d={`M${selected[0]} 0V${height}`}
              className="chart-crosshair"
            />
            <circle
              cx={selected[0]}
              cy={selected[1]}
              r="5"
              fill="currentColor"
              stroke="var(--paper)"
              strokeWidth="3"
            />
          </>
        )}
      </svg>
      {!compact && (
        <div className="sr-only">
          <table>
            <caption>{label}</caption>
            <thead>
              <tr>
                <th>Example point</th>
                <th>Value index</th>
              </tr>
            </thead>
            <tbody>
              {values.map((value, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td>{value.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected && !compact && (
        <output aria-live="polite" className="chart-tooltip">
          Example point {active! + 1} · {values[active!].toFixed(2)}
        </output>
      )}
    </div>
  );
}
