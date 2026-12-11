/**
 * Haptic feedback through navigator.vibrate where the phone supports it (Android browsers;
 * iOS Safari has no vibration API, so this quietly does nothing there).
 */
type Pattern = number | number[];

function vibrate(pattern: Pattern): void {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    // Browsers refuse (and log an error) before the user has interacted with the page.
    if ('userActivation' in navigator && !navigator.userActivation.hasBeenActive) return;
    navigator.vibrate(pattern);
  } catch {
    // Some browsers throw when vibration is blocked by a permissions policy.
  }
}

export const haptics = {
  /** A light tick for ordinary taps. */
  tap: () => vibrate(8),
  /** Hold-to-confirm started. */
  press: () => vibrate(14),
  success: () => vibrate([14, 50, 22]),
  warning: () => vibrate([24, 70, 24]),
  error: () => vibrate([32, 45, 32, 45, 32]),
};

/** Elements marked data-haptic get a tick on press (installed once, delegated). */
export function installTapHaptics(root: Document = document): () => void {
  const onPointerDown = (event: PointerEvent) => {
    const target = event.target instanceof Element ? event.target.closest('[data-haptic]') : null;
    if (target && !(target as HTMLButtonElement).disabled) haptics.tap();
  };
  root.addEventListener('pointerdown', onPointerDown, { passive: true });
  return () => root.removeEventListener('pointerdown', onPointerDown);
}
