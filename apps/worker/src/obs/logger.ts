/**
 * pino, JSON, one logger per module (manifest 3.3).
 * Never log body_text, subject, recipient addresses, tokens, or draft content.
 * Log lengths and hashes instead.
 */
import pino from 'pino';
import { env } from '../env.ts';

export interface LogContext {
  correlation_id?: string;
  mailbox_id?: string;
  message_id?: string;
  task?: string;
  graph_request_id?: string;
}

const root = pino({
  level: env.LOG_LEVEL,
  base: { service: 'worker' },
  redact: {
    // Defence in depth: if one of these ever reaches a log call, drop it.
    paths: [
      'body_text',
      'subject',
      'from_address',
      'to_addresses',
      'cc_addresses',
      'access_token',
      'refresh_token',
      'authorization',
      'clientState',
      'draft_body',
      '*.body_text',
      '*.subject',
      '*.access_token',
      '*.refresh_token',
    ],
    censor: '[redacted]',
  },
});

export function createLogger(module: string, ctx: LogContext = {}): pino.Logger {
  return root.child({ module, ...ctx });
}

export type Logger = pino.Logger;
