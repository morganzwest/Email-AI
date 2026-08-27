/**
 * Manifest section 7.6. POST /graph/lifecycle.
 *
 * reauthorizationRequired means renew or re-consent; subscriptionRemoved means
 * recreate and catch up immediately; missed means the service dropped
 * notifications and delta must run now.
 */
import { Hono } from 'hono';
import type { WorkerUtils } from 'graphile-worker';
import {
  jobKey,
} from '@mailtriage/contracts';
import { secretsMatch, sha256Hex } from '@mailtriage/contracts/crypto';
import { sql } from '../db/index.ts';
import { LifecycleEnvelopeSchema } from '../graph/types.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { enqueue } from '../tasks/task-kit.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('http/lifecycle');

export function lifecycleRoute(worker: WorkerUtils): Hono {
  const app = new Hono();

  app.post('/graph/lifecycle', async (c) => {
    const validationToken = c.req.query('validationToken');
    if (validationToken !== undefined) {
      return c.text(validationToken, 200, { 'content-type': 'text/plain' });
    }

    const correlationId = newCorrelationId('lifecycle');
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.body(null, 202);
    }

    const parsed = LifecycleEnvelopeSchema.safeParse(payload);
    if (!parsed.success) return c.body(null, 202);

    try {
      for (const event of parsed.data.value) {
        const [subscription] = await sql<{ mailbox_id: string; client_state_hash: string }[]>`
          select mailbox_id, client_state_hash from graph_subscription
           where subscription_id = ${event.subscriptionId}`;
        if (
          !subscription ||
          !event.clientState ||
          !secretsMatch(sha256Hex(event.clientState), subscription.client_state_hash)
        ) {
          continue;
        }

        switch (event.lifecycleEvent) {
          case 'reauthorizationRequired':
            await enqueue(worker, 
              'renew-subscriptions',
              { mailbox_id: subscription.mailbox_id, correlation_id: correlationId },
              { jobKey: jobKey.renewSubscriptions(subscription.mailbox_id) },
            );
            break;
          case 'subscriptionRemoved':
            await sql`
              update graph_subscription set status = 'removed'
               where subscription_id = ${event.subscriptionId}`;
            await enqueue(worker, 'renew-subscriptions', {
              mailbox_id: subscription.mailbox_id,
              correlation_id: correlationId,
            });
            await enqueue(worker, 'reconcile-delta', {
              mailbox_id: subscription.mailbox_id,
              correlation_id: correlationId,
            });
            break;
          case 'missed':
            await enqueue(worker, 'reconcile-delta', {
              mailbox_id: subscription.mailbox_id,
              correlation_id: correlationId,
            });
            break;
        }
        log.info(
          { correlation_id: correlationId, event: event.lifecycleEvent, mailbox_id: subscription.mailbox_id },
          'lifecycle event handled',
        );
      }
    } catch (e) {
      log.error({ correlation_id: correlationId, err: String(e) }, 'lifecycle handling failed');
      return c.body(null, 503);
    }

    return c.body(null, 202);
  });

  return app;
}
