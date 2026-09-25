import { createHash } from 'node:crypto';

/** SHA-256 of raw bytes as lowercase hex. drand derives a beacon's randomness exactly this way. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
