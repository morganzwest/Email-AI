/**
 * Manifest task 2.4, architecture spec 5.4. Change-notification subscriptions.
 *
 * Maximum lifetime is 4,230 minutes; renewal runs every six hours and a failed
 * renewal is an incident, not a warning, because the mailbox then depends
 * entirely on the 15-minute delta poll for freshness.
 */
import {
  SUBSCRIPTION_MINUTES,
  SUBSCRIPTION_RENEW_BEFORE_MINUTES,
  type TaskPayload,
} from '@mailtriage/contracts';
import { generateClientState, sha256Hex } from '@mailtriage/contracts/crypto';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { listConnectedMailboxes } from '../db/queries/mailbox.ts';
import { createGraphClient, type GraphClient } from '../graph/client.ts';
import { SubscriptionSchema } from '../graph/types.ts';
import { createLogger, type Logger } from '../obs/logger.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

const RESOURCE = 'me/messages';

function expiryFromNow(): string {
  return new Date(Date.now() + SUBSCRIPTION_MINUTES * 60_000).toISOString();
}

/**
 * Creates the mailbox's subscription if it has none, and stores the clientState
 * secret so the webhook handler can verify notifications against it.
 */
export async function ensureSubscription(
  graph: GraphClient,
  mailboxId: string,
  log: Logger = createLogger('tasks/renew-subscriptions'),
): Promise<void> {
  const [existing] = await sql<{ id: string; expires_at: Date }[]>`
    select id, expires_at from graph_subscription
     where mailbox_id = ${mailboxId}::uuid and resource = ${RESOURCE} and status = 'active'`;
  if (existing) return;

  const clientState = generateClientState();
  const created = await graph.post(
    '/subscriptions',
    {
      changeType: 'created,updated',
      notificationUrl: `${env.WEBHOOK_PUBLIC_URL}/graph/notifications`,
      lifecycleNotificationUrl: `${env.WEBHOOK_PUBLIC_URL}/graph/lifecycle`,
      resource: RESOURCE,
      expirationDateTime: expiryFromNow(),
      clientState,
    },
    SubscriptionSchema,
  );

  await sql`
    insert into graph_subscription
      (mailbox_id, subscription_id, resource, client_state_hash, expires_at, status)
    values (${mailboxId}::uuid, ${created.id}, ${created.resource},
            ${sha256Hex(clientState)}, ${created.expirationDateTime}::timestamptz, 'active')
    on conflict (subscription_id) do update
      set expires_at = excluded.expires_at, status = 'active', renewed_at = now()`;

  log.info({ mailbox_id: mailboxId, subscription_id: created.id }, 'subscription created');
}

/** Recreates a subscription Graph has removed, and catches up via delta. */
export async function recreateSubscription(
  mailboxId: string,
  correlationId: string,
): Promise<void> {
  await sql`
    update graph_subscription set status = 'removed'
     where mailbox_id = ${mailboxId}::uuid and resource = ${RESOURCE} and status = 'active'`;
  const graph = createGraphClient(mailboxId, correlationId);
  await ensureSubscription(graph, mailboxId);
}

async function run(payload: TaskPayload<'renew-subscriptions'>, ctx: TaskContext): Promise<void> {
  if (!payload.mailbox_id) {
    const mailboxes = await listConnectedMailboxes(sql);
    for (const mailbox of mailboxes) {
      await enqueue(ctx.helpers, 'renew-subscriptions', {
        mailbox_id: mailbox.id,
        correlation_id: newCorrelationId('cron-renew'),
      });
    }
    ctx.log.info({ mailboxes: mailboxes.length }, 'subscription renewal fanned out');
    return;
  }

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  await ensureSubscription(graph, payload.mailbox_id, ctx.log);

  const due = await sql<{ id: string; subscription_id: string }[]>`
    select id, subscription_id from graph_subscription
     where mailbox_id = ${payload.mailbox_id}::uuid and status = 'active'
       and expires_at < now() + make_interval(mins => ${SUBSCRIPTION_RENEW_BEFORE_MINUTES})`;

  for (const row of due) {
    try {
      const renewed = await graph.patch(
        `/subscriptions/${row.subscription_id}`,
        { expirationDateTime: expiryFromNow() },
        SubscriptionSchema,
      );
      await sql`
        update graph_subscription
           set expires_at = ${renewed.expirationDateTime}::timestamptz, renewed_at = now()
         where id = ${row.id}::uuid`;
      ctx.log.info({ subscription_id: row.subscription_id }, 'subscription renewed');
    } catch (e) {
      await sql`update graph_subscription set status = 'failed' where id = ${row.id}::uuid`;
      // Renewal failure is a paging incident: delta is now the only freshness
      // guarantee for this mailbox.
      ctx.log.error(
        { subscription_id: row.subscription_id, err: String(e) },
        'subscription renewal failed',
      );
      await recreateSubscription(payload.mailbox_id, payload.correlation_id).catch(() => undefined);
    }
  }

  // A mailbox producing no notifications for six hours while delta shows new
  // mail means the subscription has silently died (architecture spec 16).
  const [stale] = await sql<{ stale: boolean }[]>`
    select (max(last_notification_at) is null
            or max(last_notification_at) < now() - interval '6 hours') as stale
      from graph_subscription
     where mailbox_id = ${payload.mailbox_id}::uuid and status = 'active'`;
  if (stale?.stale) {
    ctx.log.warn('no webhook notifications in six hours; delta is carrying this mailbox');
  }
}

export default defineTask('renew-subscriptions', run);
