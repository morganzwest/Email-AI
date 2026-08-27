/**
 * Manifest task 5.3. Reverses one reversible automated action in Graph and
 * locally, then stamps the audit row.
 *
 * Only actions the system itself took are reversible, and each is reversed by
 * re-applying the recorded "before" state rather than by guessing.
 */
import { z } from 'zod';
import { AppError, type TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { createGraphClient } from '../graph/client.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

const BeforeSchema = z.object({
  folder_id: z.string().uuid().nullable().optional(),
  categories: z.array(z.string()).optional(),
});

const IdOnly = z.object({ id: z.string() });

interface AuditRow {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before: unknown;
  reversed_at: Date | null;
}

async function run(payload: TaskPayload<'undo-action'>, ctx: TaskContext): Promise<void> {
  const [entry] = await sql<AuditRow[]>`
    select id, action, entity_type, entity_id, before, reversed_at
      from audit_log
     where id = ${payload.audit_log_id} and mailbox_id = ${payload.mailbox_id}::uuid
       and reversible`;
  if (!entry) {
    throw new AppError('NOT_FOUND', 'No reversible audit entry with that id', {
      mailbox_id: payload.mailbox_id,
      audit_log_id: payload.audit_log_id,
    });
  }
  if (entry.reversed_at !== null) {
    ctx.log.info('audit entry is already reversed');
    return;
  }

  const before = BeforeSchema.safeParse(entry.before ?? {});
  if (!before.success || !entry.entity_id) {
    throw new AppError('VALIDATION_FAILED', 'Audit entry carries no usable before state', {
      mailbox_id: payload.mailbox_id,
      audit_log_id: payload.audit_log_id,
    });
  }

  const [message] = await sql<{ graph_id: string }[]>`
    select graph_id from message
     where mailbox_id = ${payload.mailbox_id}::uuid and id = ${entry.entity_id}::uuid`;
  if (!message) {
    throw new AppError('NOT_FOUND', 'The message this action touched is gone', {
      mailbox_id: payload.mailbox_id,
    });
  }

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);

  switch (entry.action) {
    case 'move_message': {
      const target = before.data.folder_id;
      if (!target) throw new AppError('VALIDATION_FAILED', 'No prior folder recorded', {});
      const [folder] = await sql<{ graph_id: string }[]>`
        select graph_id from mail_folder
         where id = ${target}::uuid and mailbox_id = ${payload.mailbox_id}::uuid`;
      if (!folder) throw new AppError('NOT_FOUND', 'The prior folder no longer exists', {});
      await graph.post(`/me/messages/${message.graph_id}/move`, { destinationId: folder.graph_id }, IdOnly);
      await sql`
        update message set folder_id = ${target}
         where mailbox_id = ${payload.mailbox_id}::uuid and id = ${entry.entity_id}::uuid`;
      break;
    }
    case 'apply_categories': {
      const categories = before.data.categories ?? [];
      await graph.patch(`/me/messages/${message.graph_id}`, { categories }, IdOnly);
      await sql`
        update message set categories = ${categories}
         where mailbox_id = ${payload.mailbox_id}::uuid and id = ${entry.entity_id}::uuid`;
      break;
    }
    case 'write_draft': {
      await graph.delete(`/me/messages/${entry.entity_id}`);
      await sql`
        update draft set status = 'discarded'
         where mailbox_id = ${payload.mailbox_id}::uuid and graph_draft_id = ${entry.entity_id}`;
      break;
    }
    default:
      throw new AppError('VALIDATION_FAILED', `No undo path for action ${entry.action}`, {
        action: entry.action,
      });
  }

  await sql`update audit_log set reversed_at = now() where id = ${payload.audit_log_id}`;
  ctx.log.info({ action: entry.action, audit_log_id: payload.audit_log_id }, 'action reversed');
}

export default defineTask('undo-action', run);
