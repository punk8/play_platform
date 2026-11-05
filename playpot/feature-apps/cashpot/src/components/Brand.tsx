export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="brand">
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path
          d="M13 14h22l4 19c-2 10-28 10-30 0z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <ellipse
          cx="24"
          cy="14"
          rx="11"
          ry="3"
          fill="var(--forest)"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="m15 26 5 4 4-7 4 7 5-4-2 10H17z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        />
      </svg>
      {!compact && (
        <span>
          Playpot<span className="brand-sub">CAPITAL, IN PLAY.</span>
        </span>
      )}
    </span>
  );
}
