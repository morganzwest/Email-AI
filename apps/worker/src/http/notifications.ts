/**
 * Manifest section 7.6. POST /graph/notifications.
 *
 * The handler does exactly two things: verify clientState, and enqueue one
 * ingest job per notification. Everything else happens downstream. Total budget
 * is three seconds, and the validation handshake must answer within ten.
 */
import { Hono } from 'hono';
import type { WorkerUtils } from 'graphile-worker';
import {
  jobKey,
} from '@mailtriage/contracts';
import { secretsMatch, sha256Hex } from '@mailtriage/contracts/crypto';
import { sql } from '../db/index.ts';
import { NotificationEnvelopeSchema } from '../graph/types.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { enqueue } from '../tasks/task-kit.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('http/notifications');

interface SubscriptionRow {
  mailbox_id: string;
  client_state_hash: string;
  status: string;
  expires_at: Date;
}

export function notificationsRoute(worker: WorkerUtils): Hono {
  const app = new Hono();

  app.post('/graph/notifications', async (c) => {
    // 1. Validation handshake. No body parsing, no auth, answer immediately.
    const validationToken = c.req.query('validationToken');
    if (validationToken !== undefined) {
      return c.text(validationToken, 200, { 'content-type': 'text/plain' });
    }

    const correlationId = newCorrelationId('hook');
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      // Return 202 even for payloads we intend to discard.
      return c.body(null, 202);
    }

    const parsed = NotificationEnvelopeSchema.safeParse(payload);
    if (!parsed.success) return c.body(null, 202);

    let accepted = 0;
    let dropped = 0;

    try {
      for (const notification of parsed.data.value) {
        const [subscription] = await sql<SubscriptionRow[]>`
          select mailbox_id, client_state_hash, status, expires_at
            from graph_subscription where subscription_id = ${notification.subscriptionId}`;

        // Unknown or expired subscription: drop and count.
        if (!subscription || subscription.status !== 'active' || subscription.expires_at < new Date()) {
          dropped += 1;
          continue;
        }
        // Constant-time comparison over digests.
        if (
          !notification.clientState ||
          !secretsMatch(sha256Hex(notification.clientState), subscription.client_state_hash)
        ) {
          dropped += 1;
          continue;
        }

        const graphId = notification.resourceData?.id;
        if (!graphId) {
          dropped += 1;
          continue;
        }

        await enqueue(worker, 
          'ingest-message',
          {
            mailbox_id: subscription.mailbox_id,
            correlation_id: correlationId,
            graph_id: graphId,
            source: 'webhook',
          },
          { jobKey: jobKey.ingestMessage(subscription.mailbox_id, graphId), jobKeyMode: 'preserve_run_at' },
        );
        await sql`
          update graph_subscription set last_notification_at = now()
           where subscription_id = ${notification.subscriptionId}`;
        accepted += 1;
      }
    } catch (e) {
      // If the database is unavailable, ask Graph to retry rather than
      // acknowledging notifications we have not queued.
      log.error({ correlation_id: correlationId, err: String(e) }, 'notification handling failed');
      return c.body(null, 503);
    }

    log.info({ correlation_id: correlationId, accepted, dropped }, 'notifications handled');
    return c.body(null, 202);
  });

  return app;
}
