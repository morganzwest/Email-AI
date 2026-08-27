'use server';
/**
 * Action-item lifecycle. Closing an action is what releases a deferred move,
 * so these writes are load-bearing for the filing pipeline, not just the UI.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';

const ActionIdSchema = z.object({
  mailboxId: z.string().uuid(),
  actionId: z.string().uuid(),
});

export async function completeAction(input: unknown): Promise<ActionResult> {
  const parsed = ActionIdSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx<{ message_id: string }[]>`
      update action_item set status = 'done', closed_at = now()
       where id = ${parsed.data.actionId} and mailbox_id = ${parsed.data.mailboxId}
         and status in ('open','in_progress')
       returning message_id`;
    const row = rows[0];
    if (!row) return fail('NOT_FOUND');

    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, user_value)
      values (${parsed.data.mailboxId}, ${row.message_id}, 'action_completed',
              ${tx.json({ action_id: parsed.data.actionId })})`;
    revalidatePath('/triage');
    return ok();
  });
}

export async function dismissAction(input: unknown): Promise<ActionResult> {
  const parsed = ActionIdSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx<{ message_id: string }[]>`
      update action_item set status = 'dismissed', closed_at = now()
       where id = ${parsed.data.actionId} and mailbox_id = ${parsed.data.mailboxId}
         and status in ('open','in_progress')
       returning message_id`;
    const row = rows[0];
    if (!row) return fail('NOT_FOUND');

    // A dismissal is the precision signal for action detection: the classifier
    // is biased toward recall, and this is how the cost of that is measured.
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, user_value)
      values (${parsed.data.mailboxId}, ${row.message_id}, 'action_dismissed',
              ${tx.json({ action_id: parsed.data.actionId })})`;
    revalidatePath('/triage');
    return ok();
  });
}

const SnoozeSchema = ActionIdSchema.extend({ until: z.coerce.date() });

export async function snoozeAction(input: unknown): Promise<ActionResult> {
  const parsed = SnoozeSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');
  if (parsed.data.until <= new Date()) return fail('VALIDATION_FAILED', 'Snooze must be in the future');

  return withUser(async (tx) => {
    const rows = await tx`
      update action_item set snoozed_until = ${parsed.data.until}, status = 'in_progress'
       where id = ${parsed.data.actionId} and mailbox_id = ${parsed.data.mailboxId}
       returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/triage');
    return ok();
  });
}
