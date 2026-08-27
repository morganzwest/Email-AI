/**
 * Manifest section 8.9. Delta is authoritative; webhooks are a latency
 * optimisation on top of it.
 *
 * This is also where the routing engine's training data comes from: a
 * parentFolderId the system did not set is a user move, a removed category is a
 * correction, and a read transition is what releases a deferred move.
 */
import { type z } from 'zod';
import {
  INGEST_WINDOW_DAYS,
  jobKey,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { decrementSenderStat, getFolderByGraphId } from '../db/queries/folder.ts';
import { listConnectedMailboxes } from '../db/queries/mailbox.ts';
import { getMessageByGraphId, markDeleted } from '../db/queries/message.ts';
import { createGraphClient, type GraphClient } from '../graph/client.ts';
import { DeltaMessageSchema, MESSAGE_LIST_SELECT, collectionOf } from '../graph/types.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

const DELTA_GONE = 'SyncStateNotFound';

interface SyncScope {
  scope: string;
  delta_link: string | null;
  graph_id: string;
}

async function monitoredScopes(mailboxId: string): Promise<SyncScope[]> {
  return sql<SyncScope[]>`
    select coalesce(s.scope, 'folder:' || f.graph_id) as scope,
           s.delta_link,
           f.graph_id
      from mail_folder f
      left join sync_state s
        on s.mailbox_id = f.mailbox_id and s.scope = 'folder:' || f.graph_id
     where f.mailbox_id = ${mailboxId}::uuid
       and (f.is_routing_target or lower(f.well_known_name) in ('inbox','sentitems'))`;
}

async function applyDeltaItem(
  mailboxId: string,
  correlationId: string,
  item: { id: string; removed: boolean; parentFolderId?: string; categories?: string[]; isRead?: boolean },
  ctx: TaskContext,
): Promise<void> {
  if (item.removed) {
    await markDeleted(sql, mailboxId, item.id);
    return;
  }

  const local = await getMessageByGraphId(sql, mailboxId, item.id);
  if (!local) {
    await enqueue(ctx.helpers, 
      'ingest-message',
      { mailbox_id: mailboxId, correlation_id: correlationId, graph_id: item.id, source: 'delta' },
      { jobKey: jobKey.ingestMessage(mailboxId, item.id), jobKeyMode: 'preserve_run_at' },
    );
    return;
  }

  // A folder difference the system did not cause is a user move: the strongest
  // correction signal there is.
  if (item.parentFolderId) {
    const folder = await getFolderByGraphId(sql, mailboxId, item.parentFolderId);
    if (folder && folder.id !== local.folder_id) {
      await sql.begin(async (tx) => {
        await tx`
          update message set folder_id = ${folder.id}, updated_at = now()
           where mailbox_id = ${mailboxId}::uuid and id = ${local.id}::uuid`;
        await tx`
          insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
          values (${mailboxId}::uuid, ${local.id}::uuid, 'folder_correction',
                  ${tx.json({ folder_id: local.folder_id })},
                  ${tx.json({ folder_id: folder.id })})`;
      });
      if (local.folder_id) {
        await decrementSenderStat(sql, {
          mailboxId,
          folderId: local.folder_id,
          address: local.from_address,
          domain: local.from_domain,
        });
      }
      await sql`
        insert into folder_sender_stat (mailbox_id, folder_id, scope, key, n, last_seen_at)
        select ${mailboxId}::uuid, ${folder.id}::uuid, scope, key, 1, now()
          from (values ('address', ${local.from_address}::citext),
                       ('domain', ${local.from_domain}::citext)) as v(scope, key)
         where key is not null
        on conflict (mailbox_id, folder_id, scope, key)
          do update set n = folder_sender_stat.n + 1, last_seen_at = now()`;
    }
  }

  // A category the system applied and the user removed is a correction.
  if (item.categories) {
    const removed = local.categories.filter((c) => !item.categories?.includes(c));
    if (removed.length > 0) {
      await sql`
        insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
        values (${mailboxId}::uuid, ${local.id}::uuid, 'category_correction',
                ${sql.json({ categories: local.categories })},
                ${sql.json({ categories: item.categories })})`;
    }
    await sql`
      update message set categories = ${item.categories}, updated_at = now()
       where mailbox_id = ${mailboxId}::uuid and id = ${local.id}::uuid`;
  }

  // A read transition starts the deferred move clock.
  if (item.isRead !== undefined && item.isRead !== local.is_read) {
    await sql`
      update message
         set is_read = ${item.isRead},
             read_at = case when ${item.isRead} and read_at is null then now() else read_at end,
             updated_at = now()
       where mailbox_id = ${mailboxId}::uuid and id = ${local.id}::uuid`;
  }
}

async function reconcileScope(
  graph: GraphClient,
  mailboxId: string,
  correlationId: string,
  scope: SyncScope,
  ctx: TaskContext,
): Promise<void> {
  let next: string | null =
    scope.delta_link ??
    `/me/mailFolders/${scope.graph_id}/messages/delta?$select=${MESSAGE_LIST_SELECT}`;
  let deltaLink: string | null = null;
  let seen = 0;

  const pageSchema = collectionOf(DeltaMessageSchema);
  type DeltaPage = z.infer<typeof pageSchema>;

  try {
    while (next !== null) {
      const page: DeltaPage = await graph.get(next, pageSchema, { preferBodyText: true });
      for (const item of page.value) {
        seen += 1;
        await applyDeltaItem(
          mailboxId,
          correlationId,
          {
            id: item.id,
            removed: item['@removed'] !== undefined,
            ...(item.parentFolderId === undefined ? {} : { parentFolderId: item.parentFolderId }),
            ...(item.categories === undefined ? {} : { categories: item.categories }),
            ...(item.isRead === undefined ? {} : { isRead: item.isRead }),
          },
          ctx,
        );
      }
      deltaLink = page['@odata.deltaLink'] ?? null;
      next = page['@odata.nextLink'] ?? null;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // A rejected delta token means a full re-enumeration of the ingest window.
    if (message.includes('410') || message.includes(DELTA_GONE)) {
      ctx.log.warn({ scope: scope.scope }, 'delta token rejected, re-enumerating');
      await sql`
        update sync_state set delta_link = null
         where mailbox_id = ${mailboxId}::uuid and scope = ${scope.scope}`;
      await enqueue(ctx.helpers, 
        'backfill-page',
        {
          mailbox_id: mailboxId,
          correlation_id: correlationId,
          folder_graph_id: scope.graph_id,
          next_link: null,
        },
        {
          jobKey: jobKey.backfillPage(mailboxId, scope.graph_id, 'redo'),
          jobKeyMode: 'preserve_run_at',
        },
      );
      return;
    }
    await sql`
      insert into sync_state (mailbox_id, scope, last_run_at, last_error, consecutive_failures)
      values (${mailboxId}::uuid, ${scope.scope}, now(), ${message}, 1)
      on conflict (mailbox_id, scope) do update
        set last_run_at = now(), last_error = ${message},
            consecutive_failures = sync_state.consecutive_failures + 1`;
    throw e;
  }

  await sql`
    insert into sync_state (mailbox_id, scope, delta_link, last_run_at, last_success_at)
    values (${mailboxId}::uuid, ${scope.scope}, ${deltaLink}, now(), now())
    on conflict (mailbox_id, scope) do update
      set delta_link = coalesce(${deltaLink}, sync_state.delta_link),
          last_run_at = now(), last_success_at = now(),
          consecutive_failures = 0, last_error = null`;

  ctx.log.debug({ scope: scope.scope, items: seen, window_days: INGEST_WINDOW_DAYS }, 'scope reconciled');
}

async function run(payload: TaskPayload<'reconcile-delta'>, ctx: TaskContext): Promise<void> {
  if (!payload.mailbox_id) {
    const mailboxes = await listConnectedMailboxes(sql);
    for (const mailbox of mailboxes) {
      await enqueue(ctx.helpers, 
        'reconcile-delta',
        { mailbox_id: mailbox.id, correlation_id: newCorrelationId('cron-delta') },
        { jobKey: jobKey.reconcileDelta(mailbox.id), jobKeyMode: 'preserve_run_at' },
      );
    }
    ctx.log.info({ mailboxes: mailboxes.length }, 'delta reconciliation fanned out');
    return;
  }

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  const scopes = await monitoredScopes(payload.mailbox_id);
  for (const scope of scopes) {
    await reconcileScope(graph, payload.mailbox_id, payload.correlation_id, scope, ctx);
  }
  ctx.log.info({ scopes: scopes.length }, 'delta reconciliation complete');
}

export default defineTask('reconcile-delta', run);
