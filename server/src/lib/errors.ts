import type { ApiErrorCode } from '@pc-remote/shared';
import { firstIssueMessage, PASSCODE_NOT_SET_MESSAGE, UNLOCK_REQUIRED_MESSAGE } from '@pc-remote/shared';
import type { z } from 'zod';

/** An error that maps directly to an HTTP response `{ error: { code, message } }`. */
export interface HttpErrorDetails {
  attemptsLeft?: number;
  lockedUntil?: string;
  reason?: string;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly details?: HttpErrorDetails,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);
export const validationError = (message: string) => new HttpError(400, 'validation_error', message);
export const unauthorized = (message = 'Authentication required') => new HttpError(401, 'unauthorized', message);
export const tokenExpired = () => new HttpError(401, 'token_expired', 'Access token expired');
export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const conflict = (message: string) => new HttpError(409, 'conflict', message);
export const invalidCode = () => new HttpError(400, 'invalid_code', 'Invalid or expired pairing code');
export const notSupported = (message: string) => new HttpError(409, 'not_supported', message);
export const unlockRequired = () => new HttpError(403, 'unlock_required', UNLOCK_REQUIRED_MESSAGE);
export const passcodeNotSet = () => new HttpError(409, 'passcode_not_set', PASSCODE_NOT_SET_MESSAGE);
export const pcOffline = () => new HttpError(409, 'pc_offline', 'The PC is offline. It must be online to check the passcode.');

/** Parses `input` with a zod schema or throws a 400 validation error. */
export function parseOrThrow<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw validationError(firstIssueMessage(result.error));
  return result.data;
}
