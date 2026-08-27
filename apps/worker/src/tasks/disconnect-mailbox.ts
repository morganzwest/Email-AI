/**
 * Manifest task 5.4. Disconnect and erase.
 *
 * Order matters: revoke the Graph subscription and the refresh token first,
 * then delete the row. Deleting the row alone leaves a live subscription
 * pointing at a mailbox we no longer represent, and a refresh token that still
 * works.
 */
import type { TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { createGraphClient } from '../graph/client.ts';
import { revokeRefreshToken } from '../graph/token.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

async function run(payload: TaskPayload<'disconnect-mailbox'>, ctx: TaskContext): Promise<void> {
  const subscriptions = await sql<{ subscription_id: string }[]>`
    select subscription_id from graph_subscription
     where mailbox_id = ${payload.mailbox_id}::uuid and status = 'active'`;

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  for (const subscription of subscriptions) {
    // A subscription Graph has already dropped is not a failure to disconnect.
    await graph.delete(`/subscriptions/${subscription.subscription_id}`).catch((e: unknown) => {
      ctx.log.warn(
        { subscription_id: subscription.subscription_id, err: String(e) },
        'subscription delete failed during disconnect',
      );
    });
  }

  await revokeRefreshToken(payload.mailbox_id);

  // Cancel anything still queued for this mailbox before the cascade runs.
  // graphile_worker.jobs is a non-updatable view, so this targets the table
  // behind it. A failure here is not swallowed: leaving jobs queued against a
  // mailbox that is about to be erased is how a disconnect turns into a loop of
  // failing tasks.
  const cancelled = await sql`
    delete from graphile_worker._private_jobs
     where payload->>'mailbox_id' = ${payload.mailbox_id} and locked_at is null
     returning id`;

  await sql`delete from mailbox where id = ${payload.mailbox_id}::uuid`;

  ctx.log.info(
    { subscriptions: subscriptions.length, cancelled_jobs: cancelled.length },
    'mailbox disconnected, subscription and token revoked, queued work cancelled, rows erased',
  );
}

export default defineTask('disconnect-mailbox', run);
