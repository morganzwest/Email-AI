/**
 * Manifest task 5.5, architecture spec 14. Nightly retention sweep.
 *
 * Bodies are purged on schedule; metadata, embeddings, style features and
 * routing decisions persist. Raising the retention window does not resurrect
 * what has already been purged; the window applies forward only.
 */
import type { TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

async function run(_payload: TaskPayload<'purge-bodies'>, ctx: TaskContext): Promise<void> {
  const purged = await sql<{ mailbox_id: string; n: string }[]>`
    with purged as (
      update message
         set body_text = null, bodies_purged_at = now()
       where purge_bodies_after is not null
         and purge_bodies_after < now()
         and body_text is not null
      returning mailbox_id
    )
    select mailbox_id, count(*)::text as n from purged group by mailbox_id`;

  for (const row of purged) {
    await sql`
      insert into audit_log (mailbox_id, actor, action, entity_type, entity_id, after, reversible)
      values (${row.mailbox_id}::uuid, 'system', 'purge_bodies', 'mailbox', ${row.mailbox_id},
              ${sql.json({ messages: Number(row.n) })}, false)`;
  }

  ctx.log.info(
    { mailboxes: purged.length, messages: purged.reduce((a, r) => a + Number(r.n), 0) },
    'retention sweep complete',
  );
}

export default defineTask('purge-bodies', run);
