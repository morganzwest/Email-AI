/**
 * Manifest 8.8. The deferred move trigger, run every 10 minutes.
 *
 * A move executes only once the message is read, has been read for at least a
 * minute, carries no open action, and has no draft awaiting the user. A second
 * selection commits anything deferred longer than the sweep window where read
 * state was the only blocker.
 */
import {
  DEFERRED_MOVE_QUIET_SECONDS,
  DEFERRED_MOVE_SWEEP_HOURS,
  DEFERRED_SWEEP_BATCH,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { createGraphClient } from '../graph/client.ts';
import { commitDeferredMove } from '../pipeline/commit.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

interface EligibleRow {
  decision_id: string;
  message_id: string;
  mailbox_id: string;
}

async function run(payload: TaskPayload<'sweep-deferred-moves'>, ctx: TaskContext): Promise<void> {
  const rows = await sql<EligibleRow[]>`
    with eligible as (
      select d.id as decision_id, d.message_id, d.mailbox_id,
             row_number() over (partition by d.mailbox_id order by d.created_at) as rn
        from routing_decision d
        join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
        join mailbox mb on mb.id = d.mailbox_id
        left join mail_folder f on f.id = d.proposed_folder_id
       where d.outcome = 'deferred'
         and mb.connection_status = 'connected'
         and mb.automation_mode = 'auto'
         and not m.is_deleted
         and coalesce(f.is_frozen, false) = false
         and (
           (
             m.is_read = true
             and m.read_at < now() - make_interval(secs => ${DEFERRED_MOVE_QUIET_SECONDS})
             and not exists (
               select 1 from action_item a
                where a.mailbox_id = m.mailbox_id and a.message_id = m.id
                  and a.status in ('open','in_progress'))
             and not exists (
               select 1 from draft dr
                where dr.mailbox_id = m.mailbox_id and dr.message_id = m.id
                  and dr.status in ('generated','written_to_outlook','edited'))
           )
           or (
             -- Deferred longer than the sweep window with read state the only
             -- outstanding blocker: commit regardless.
             d.created_at < now() - make_interval(hours => ${DEFERRED_MOVE_SWEEP_HOURS})
             and not exists (
               select 1 from action_item a
                where a.mailbox_id = m.mailbox_id and a.message_id = m.id
                  and a.status in ('open','in_progress'))
             and not exists (
               select 1 from draft dr
                where dr.mailbox_id = m.mailbox_id and dr.message_id = m.id
                  and dr.status in ('generated','written_to_outlook','edited'))
           )
         )
    )
    select decision_id, message_id, mailbox_id from eligible where rn <= ${DEFERRED_SWEEP_BATCH}`;

  let moved = 0;
  for (const row of rows) {
    const graph = createGraphClient(row.mailbox_id, payload.correlation_id);
    const result = await commitDeferredMove(graph, {
      mailboxId: row.mailbox_id,
      messageId: row.message_id,
      decisionId: row.decision_id,
      correlationId: payload.correlation_id,
    });
    if (result.moved) moved += 1;
  }

  ctx.log.info({ eligible: rows.length, moved }, 'deferred move sweep complete');
}

export default defineTask('sweep-deferred-moves', run);
