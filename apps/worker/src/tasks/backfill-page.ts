/**
 * Manifest task 2.2, architecture spec 5.1 and 5.2.
 *
 * Fetches one page of a folder's messages with $select only, then enqueues
 * ingest jobs for each. Bodies are hydrated by ingest-message in $batch groups,
 * because bodies are the dominant payload and most messages need only the first
 * couple of thousand characters.
 */
import {
  GRAPH_PAGE_SIZE,
  INGEST_WINDOW_DAYS,
  PROFILE_WINDOW_DAYS,
  jobKey,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sha256Hex } from '@mailtriage/contracts/crypto';
import { sql } from '../db/index.ts';
import { getFolderByGraphId } from '../db/queries/folder.ts';
import { setBackfillState } from '../db/queries/mailbox.ts';
import { createGraphClient } from '../graph/client.ts';
import { MESSAGE_LIST_SELECT, MessageListItemSchema, collectionOf } from '../graph/types.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

function windowStart(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function run(payload: TaskPayload<'backfill-page'>, ctx: TaskContext): Promise<void> {
  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  const folder = await getFolderByGraphId(sql, payload.mailbox_id, payload.folder_graph_id);
  if (!folder) {
    ctx.log.warn({ folder_graph_id: payload.folder_graph_id }, 'folder is gone, skipping backfill');
    return;
  }

  // Ingest shallow, profile deep: Sent Items needs the long window so the style
  // corpus exists, everything else only needs the ingest window.
  const isSentItems = (folder.well_known_name ?? '').toLowerCase() === 'sentitems';
  const since = windowStart(isSentItems ? PROFILE_WINDOW_DAYS : INGEST_WINDOW_DAYS);

  const path =
    payload.next_link ??
    `/me/mailFolders/${payload.folder_graph_id}/messages` +
      `?$filter=receivedDateTime ge ${since}` +
      `&$select=${MESSAGE_LIST_SELECT}` +
      `&$orderby=receivedDateTime desc` +
      `&$top=${GRAPH_PAGE_SIZE}`;

  const page = await graph.get(path, collectionOf(MessageListItemSchema), {
    preferBodyText: true,
  });

  for (const item of page.value) {
    await enqueue(ctx.helpers, 
      'ingest-message',
      {
        mailbox_id: payload.mailbox_id,
        correlation_id: payload.correlation_id,
        graph_id: item.id,
        source: 'backfill',
      },
      { jobKey: jobKey.ingestMessage(payload.mailbox_id, item.id), jobKeyMode: 'preserve_run_at' },
    );
  }

  const nextLink = page['@odata.nextLink'] ?? null;
  if (nextLink) {
    await enqueue(ctx.helpers, 
      'backfill-page',
      {
        mailbox_id: payload.mailbox_id,
        correlation_id: payload.correlation_id,
        folder_graph_id: payload.folder_graph_id,
        next_link: nextLink,
      },
      {
        jobKey: jobKey.backfillPage(
          payload.mailbox_id,
          payload.folder_graph_id,
          sha256Hex(nextLink).slice(0, 16),
        ),
        jobKeyMode: 'preserve_run_at',
      },
    );
  } else {
    await sql`
      insert into sync_state (mailbox_id, scope, last_run_at, last_success_at)
      values (${payload.mailbox_id}::uuid, ${'folder:' + payload.folder_graph_id}, now(), now())
      on conflict (mailbox_id, scope)
        do update set last_run_at = now(), last_success_at = now(), consecutive_failures = 0`;
    await maybeFinishBackfill(payload.mailbox_id, ctx);
  }

  ctx.log.info(
    { folder_path: folder.path, count: page.value.length, has_next: nextLink !== null },
    'backfill page ingested',
  );
}

/** The last folder to finish flips the mailbox into profiling. */
async function maybeFinishBackfill(mailboxId: string, ctx: TaskContext): Promise<void> {
  const [row] = await sql<{ pending: string }[]>`
    select count(*) as pending
      from mail_folder f
      left join sync_state s
        on s.mailbox_id = f.mailbox_id and s.scope = 'folder:' || f.graph_id
     where f.mailbox_id = ${mailboxId}::uuid and s.last_success_at is null`;
  if (Number(row?.pending ?? 1) > 0) return;

  await setBackfillState(sql, mailboxId, 'profiling');
  await enqueue(ctx.helpers, 'profile-folders', {
    mailbox_id: mailboxId,
    correlation_id: ctx.correlationId,
  });
  await enqueue(ctx.helpers, 
    'rebuild-style',
    { mailbox_id: mailboxId, correlation_id: ctx.correlationId },
    { jobKey: jobKey.rebuildStyle(mailboxId), jobKeyMode: 'preserve_run_at' },
  );
}

export default defineTask('backfill-page', run);
