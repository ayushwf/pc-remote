import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { haptics } from '../lib/haptics.ts';

/** How long a destructive action must be held. Tests shorten it. */
export const holdSettings = { durationMs: 1200 };

type HoldState = 'idle' | 'holding' | 'done';

/**
 * Press-and-hold to confirm (shutdown, restart, log off): a ring fills while the button is
 * held, and the action runs only when the ring is full. Releasing early cancels. Works with
 * touch, mouse and the keyboard (hold Space or Enter); screen readers announce the hint.
 */
export function HoldButton({
  label,
  sublabel,
  icon,
  onConfirm,
  disabled = false,
  compact = false,
}: {
  label: string;
  sublabel?: string | undefined;
  icon: ReactNode;
  onConfirm: () => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [state, setState] = useState<HoldState>('idle');
  const [hint, setHint] = useState(false);
  const timer = useRef<number | null>(null);
  const resetTimer = useRef<number | null>(null);
  const hintId = useId();

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    },
    [],
  );

  const start = () => {
    if (disabled || timer.current !== null) return;
    haptics.press();
    setHint(false);
    setState('holding');
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setState('done');
      haptics.success();
      onConfirm();
      resetTimer.current = window.setTimeout(() => setState('idle'), 700);
    }, holdSettings.durationMs);
  };

  const cancel = () => {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
    setState('idle');
    setHint(true);
  };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    // Keep receiving pointer events if the finger drifts slightly off the button.
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Not supported everywhere (e.g. test environments).
    }
    start();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
      event.preventDefault();
      start();
    }
  };

  const onKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'Enter') cancel();
  };

  return (
    <button
      type="button"
      className={`power-tile danger ${state}`}
      style={{ '--hold-ms': `${holdSettings.durationMs}ms` } as CSSProperties}
      disabled={disabled}
      aria-label={label}
      aria-describedby={hintId}
      onPointerDown={onPointerDown}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={cancel}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className="tile-icon">
        <svg className="hold-ring" viewBox="0 0 72 72" aria-hidden="true">
          <circle cx="36" cy="36" r="33" pathLength={100} />
        </svg>
        {icon}
      </span>
      {compact ? (
        <span className="tile-text">
          <span className="tile-label">{label}</span>
          <span className="tile-sub">{sublabel ?? 'Hold to confirm'}</span>
        </span>
      ) : (
        <>
          <span className="tile-label">{label}</span>
          <span className="tile-sub">{sublabel ?? 'Hold to confirm'}</span>
        </>
      )}
      <span id={hintId} className="sr-only">
        Press and hold to {label.toLowerCase()}.
      </span>
      {hint ? (
        <span className="hold-hint" role="status">
          Keep holding to {label.toLowerCase()}
        </span>
      ) : null}
    </button>
  );
}
