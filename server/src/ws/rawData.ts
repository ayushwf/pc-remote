import type { RawData } from 'ws';

/**
 * Decodes a text frame. `ws` delivers Buffers by default, but its RawData type also covers
 * ArrayBuffers and fragmented frames, whose toString() would not return the text.
 */
export function rawDataToText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
