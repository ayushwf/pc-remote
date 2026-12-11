import { z } from 'zod';
import {
  DEVICE_NAME_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  MESSAGE_MAX_LENGTH,
  PAIRING_CODE_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  URL_MAX_LENGTH,
} from './constants.ts';

/** Matches C0/C1 control characters except tab, line feed and carriage return. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_WHITESPACE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_OR_WHITESPACE = /[\s\u0000-\u001F\u007F-\u009F]/;

export const PLATFORMS = ['win32', 'darwin', 'linux'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const platformSchema = z.enum(PLATFORMS);

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX_LENGTH, 'Email is too long')
  .pipe(z.email({ error: 'Enter a valid email address' }));

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters`);

export const deviceNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(DEVICE_NAME_MAX_LENGTH, `Name must be at most ${DEVICE_NAME_MAX_LENGTH} characters`)
  .refine((v) => !ANY_CONTROL_OR_WHITESPACE.test(v.replace(/ /g, '')), 'Name contains invalid characters');

export const pairingCodeSchema = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${PAIRING_CODE_LENGTH}}$`), `Enter the ${PAIRING_CODE_LENGTH}-digit code`);

export const messageTextSchema = z
  .string()
  .trim()
  .min(1, 'Message is required')
  .max(MESSAGE_MAX_LENGTH, `Message must be at most ${MESSAGE_MAX_LENGTH} characters`)
  .refine((v) => !CONTROL_CHARS_EXCEPT_WHITESPACE.test(v), 'Message contains invalid characters');

/**
 * True only for absolute http(s) URLs with a host, no embedded credentials and no
 * whitespace/control characters. Everything else (javascript:, file:, data:, custom
 * protocol handlers, UNC paths, ...) is rejected.
 */
export function isSafeHttpUrl(value: string): boolean {
  if (value.length === 0 || value.length > URL_MAX_LENGTH) return false;
  if (ANY_CONTROL_OR_WHITESPACE.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.hostname.length === 0) return false;
  if (url.username !== '' || url.password !== '') return false;
  return true;
}

/** Validates and normalises (WHATWG serialisation, percent-encoded) an http(s) URL. */
export const httpUrlSchema = z
  .string()
  .trim()
  .max(URL_MAX_LENGTH, `URL must be at most ${URL_MAX_LENGTH} characters`)
  .refine(isSafeHttpUrl, 'Only http:// and https:// web addresses are allowed')
  .transform((v) => new URL(v).href)
  .refine((v) => v.length <= URL_MAX_LENGTH, 'URL is too long');

export const idSchema = z.uuid();

/** Formats the first zod issue as a human-readable message. */
export function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid input';
  const field = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${field}${issue.message}`;
}
