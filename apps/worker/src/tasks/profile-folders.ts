/**
 * Cron fan-out, manifest 5.11. One profile-folder job per eligible folder,
 * capped at MAX_ROUTING_TARGETS by volume so a 400-folder mailbox does not
 * profile its entire long tail every week (architecture spec 16).
 */
import { MAX_ROUTING_TARGETS, jobKey, type TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { listConnectedMailboxes } from '../db/queries/mailbox.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

async function enqueueForMailbox(
  mailboxId: string,
  correlationId: string,
  ctx: TaskContext,
): Promise<number> {
  const folders = await sql<{ id: string }[]>`
    select f.id
      from mail_folder f
     where f.mailbox_id = ${mailboxId}::uuid and not f.is_frozen
     order by coalesce(f.total_item_count, 0) desc
     limit ${MAX_ROUTING_TARGETS}`;

  for (const folder of folders) {
    await enqueue(ctx.helpers, 
      'profile-folder',
      { mailbox_id: mailboxId, correlation_id: correlationId, folder_id: folder.id },
      { jobKey: jobKey.profileFolder(folder.id), jobKeyMode: 'preserve_run_at' },
    );
  }
  return folders.length;
}

async function run(payload: TaskPayload<'profile-folders'>, ctx: TaskContext): Promise<void> {
  if (payload.mailbox_id) {
    const n = await enqueueForMailbox(payload.mailbox_id, payload.correlation_id, ctx);
    ctx.log.info({ folders: n }, 'folder profiling enqueued');
    return;
  }
  // Cron tick: fan out one job per eligible mailbox rather than looping inline.
  const mailboxes = await listConnectedMailboxes(sql);
  for (const mailbox of mailboxes) {
    await enqueueForMailbox(mailbox.id, newCorrelationId('cron-profile'), ctx);
  }
  ctx.log.info({ mailboxes: mailboxes.length }, 'weekly folder profiling fanned out');
}

export default defineTask('profile-folders', run);
