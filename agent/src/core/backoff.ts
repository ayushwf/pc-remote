export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  /** Fraction of random jitter applied in both directions (0.2 = ±20%). */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1_000, maxMs: 60_000, jitter: 0.2 };

/**
 * Exponential backoff with jitter: 1 s, 2 s, 4 s, ... capped at `maxMs`.
 * Jitter spreads reconnects so many agents do not stampede a restarted server.
 */
export function backoffDelay(attempt: number, options: BackoffOptions = DEFAULT_BACKOFF, random = Math.random): number {
  const exp = Math.min(options.maxMs, options.baseMs * 2 ** Math.max(0, Math.min(attempt, 30)));
  const factor = 1 + options.jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(Math.min(options.maxMs * (1 + options.jitter), exp * factor)));
}
