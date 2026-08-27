'use server';
/**
 * Triage actions, manifest 12.2. Approving or rejecting a proposed filing is
 * the highest-signal feedback the system gets, so every one of these writes a
 * feedback_event alongside the state change.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { jobKey, toJsonOrNull } from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';
import { actionCorrelationId, enqueueFromAction } from '../lib/queue.ts';

const DecisionSchema = z.object({
  mailboxId: z.string().uuid(),
  decisionId: z.string().uuid(),
});

/** Approving a review-queue item commits the move the system proposed. */
export async function approveRouting(input: unknown): Promise<ActionResult> {
  const parsed = DecisionSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [decision] = await tx<{ message_id: string; proposed_folder_id: string | null }[]>`
      select message_id, proposed_folder_id from routing_decision
       where id = ${parsed.data.decisionId} and mailbox_id = ${parsed.data.mailboxId}
         and outcome = 'review'`;
    if (!decision) return fail('NOT_FOUND');
    if (!decision.proposed_folder_id) return fail('CONFLICT', 'This decision proposes no folder');

    await enqueueFromAction(
      tx,
      'commit-message',
      {
        mailbox_id: parsed.data.mailboxId,
        correlation_id: actionCorrelationId('approve'),
        message_id: decision.message_id,
        decision_id: parsed.data.decisionId,
      },
      jobKey.commitMessage(decision.message_id),
    );
    revalidatePath('/triage');
    return ok();
  });
}

export async function rejectRouting(input: unknown): Promise<ActionResult> {
  const parsed = DecisionSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [decision] = await tx<{ message_id: string; proposed_folder_id: string | null }[]>`
      select message_id, proposed_folder_id from routing_decision
       where id = ${parsed.data.decisionId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!decision) return fail('NOT_FOUND');

    await tx`
      update routing_decision set outcome = 'suppressed'
       where id = ${parsed.data.decisionId}`;
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
      values (${parsed.data.mailboxId}, ${decision.message_id}, 'folder_correction',
              ${tx.json({ folder_id: decision.proposed_folder_id })},
              ${tx.json({ rejected: true })})`;
    revalidatePath('/triage');
    return ok();
  });
}

const ChooseFolderSchema = DecisionSchema.extend({ folderId: z.string().uuid() });

/** The user picking a different folder is a correction, and is filed as one. */
export async function chooseFolder(input: unknown): Promise<ActionResult> {
  const parsed = ChooseFolderSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [decision] = await tx<{ message_id: string; proposed_folder_id: string | null }[]>`
      select message_id, proposed_folder_id from routing_decision
       where id = ${parsed.data.decisionId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!decision) return fail('NOT_FOUND');

    const [folder] = await tx<{ id: string }[]>`
      select id from mail_folder
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}
         and is_routing_target`;
    if (!folder) return fail('NOT_FOUND', 'That folder is not a routing target');

    await tx`
      update routing_decision
         set proposed_folder_id = ${parsed.data.folderId}, folder_confidence = 1.0
       where id = ${parsed.data.decisionId}`;
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
      values (${parsed.data.mailboxId}, ${decision.message_id}, 'folder_correction',
              ${tx.json({ folder_id: decision.proposed_folder_id })},
              ${tx.json({ folder_id: parsed.data.folderId })})`;
    await enqueueFromAction(
      tx,
      'commit-message',
      {
        mailbox_id: parsed.data.mailboxId,
        correlation_id: actionCorrelationId('choose'),
        message_id: decision.message_id,
        decision_id: parsed.data.decisionId,
      },
      jobKey.commitMessage(decision.message_id),
    );
    revalidatePath('/triage');
    return ok();
  });
}

const UndoSchema = z.object({
  mailboxId: z.string().uuid(),
  auditLogId: z.coerce.number().int(),
});

/**
 * Undo reverses the Graph mutation, so it is the worker's job. The audit row is
 * marked reversed only once the worker has actually reversed it, which is why
 * this action stops at enqueueing.
 */
export async function undoRouting(input: unknown): Promise<ActionResult> {
  const parsed = UndoSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [entry] = await tx<
      { id: string; action: string; entity_id: string | null; before: unknown; reversed_at: Date | null }[]
    >`
      select id, action, entity_id, before, reversed_at from audit_log
       where id = ${parsed.data.auditLogId} and mailbox_id = ${parsed.data.mailboxId}
         and reversible`;
    if (!entry) return fail('NOT_FOUND');
    if (entry.reversed_at !== null) return fail('CONFLICT', 'This action has already been reversed');

    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
      values (${parsed.data.mailboxId},
              ${entry.action === 'move_message' ? entry.entity_id : null},
              'folder_correction', ${tx.json(toJsonOrNull(entry.before))}, ${tx.json({ undo: true })})`;
    await enqueueFromAction(
      tx,
      'undo-action',
      {
        mailbox_id: parsed.data.mailboxId,
        correlation_id: actionCorrelationId('undo'),
        audit_log_id: parsed.data.auditLogId,
      },
      jobKey.undoAction(parsed.data.auditLogId),
    );
    revalidatePath('/activity');
    return ok();
  });
}
