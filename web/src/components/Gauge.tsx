import { useEffect, useId, useState } from 'react';

const RADIUS = 32;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

type Tone = 'normal' | 'warn' | 'danger';

const STOPS: Record<Tone, [string, string]> = {
  normal: ['#3b82f6', '#8b5cf6'],
  warn: ['#f59e0b', '#f97316'],
  danger: ['#fb7185', '#e11d48'],
};

/**
 * Circular gauge that animates from empty to its value. The value text is plain text so it
 * stays readable by screen readers and tests ("23%").
 */
export function Gauge({
  label,
  percent,
  display,
  sub,
  tone = 'normal',
}: {
  label: string;
  /** 0–100, or null when unknown (draws an empty ring). */
  percent: number | null;
  display: string;
  sub?: string | undefined;
  tone?: Tone;
}) {
  const gradientId = `g${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const target = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  // Start empty, then animate to the value after the first paint.
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(target));
    return () => cancelAnimationFrame(frame);
  }, [target]);
  const [from, to] = STOPS[tone];

  return (
    <div className="gauge">
      <div className="gauge-ring">
        <svg viewBox="0 0 80 80" aria-hidden="true">
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor={from} />
              <stop offset="1" stopColor={to} />
            </linearGradient>
          </defs>
          <circle className="gauge-track" cx="40" cy="40" r={RADIUS} />
          <circle
            className="gauge-value"
            cx="40"
            cy="40"
            r={RADIUS}
            stroke={`url(#${gradientId})`}
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={CIRCUMFERENCE * (1 - shown / 100)}
          />
        </svg>
        <span className="gauge-center">{display}</span>
      </div>
      <span className="gauge-label">{label}</span>
      {sub ? <span className="gauge-sub">{sub}</span> : null}
    </div>
  );
}

export function loadTone(percent: number | null | undefined): Tone {
  if (percent === null || percent === undefined) return 'normal';
  if (percent >= 90) return 'danger';
  if (percent >= 70) return 'warn';
  return 'normal';
}

export function batteryTone(percent: number | null | undefined, charging: boolean | null | undefined): Tone {
  if (percent === null || percent === undefined || charging) return 'normal';
  if (percent <= 10) return 'danger';
  if (percent <= 25) return 'warn';
  return 'normal';
}
