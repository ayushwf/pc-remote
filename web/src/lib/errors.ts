import { ApiError } from '../api/client.ts';

/** A human-readable message for a failed request. */
export function errorText(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err instanceof ApiError) {
    if (err.code === 'rate_limited') return 'Too many requests in a short time. Wait a moment and try again.';
    return err.message || fallback;
  }
  return fallback;
}
