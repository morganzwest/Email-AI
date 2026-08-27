/**
 * Correlation ids are minted at webhook receipt or at a cron tick and threaded
 * through every enqueued payload (manifest 3.3).
 */
import { randomBytes } from 'node:crypto';

export function newCorrelationId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}
