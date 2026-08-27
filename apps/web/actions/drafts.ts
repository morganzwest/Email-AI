'use server';
/**
 * Draft review actions, manifest 12.2 and 13.
 *
 * Every edit is diffed against the generated text and stored as a
 * feedback_event: the edit distance is the strongest style signal available,
 * and it is the metric the draft-acceptance target is measured on.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { editDistance, jobKey } from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';
import { actionCorrelationId, enqueueFromAction } from '../lib/queue.ts';

const DraftSchema = z.object({
  mailboxId: z.string().uuid(),
  draftId: z.string().uuid(),
});

const SaveEditSchema = DraftSchema.extend({ bodyText: z.string().min(1).max(20_000) });

export async function saveDraftEdit(input: unknown): Promise<ActionResult<{ editDistance: number }>> {
  const parsed = SaveEditSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [draft] = await tx<{ body_text: string; message_id: string }[]>`
      select body_text, message_id from draft
       where id = ${parsed.data.draftId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!draft) return fail('NOT_FOUND');

    const distance = editDistance(draft.body_text, parsed.data.bodyText);
    await tx`
      update draft
         set edited_body_text = ${parsed.data.bodyText}, edit_distance = ${distance},
             status = 'edited', updated_at = now()
       where id = ${parsed.data.draftId}`;
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
      values (${parsed.data.mailboxId}, ${draft.message_id}, 'draft_edited',
              ${tx.json({ length: draft.body_text.length })},
              ${tx.json({ length: parsed.data.bodyText.length, edit_distance: distance })})`;
    revalidatePath('/triage');
    revalidatePath(`/drafts/${parsed.data.draftId}`);
    return ok({ editDistance: distance });
  });
}

/**
 * Accept marks the draft ready in the review surface. The Outlook Drafts folder
 * is the delivery surface and already holds the same object; there is no send
 * path in v1, so accepting never transmits anything.
 */
export async function acceptDraft(input: unknown): Promise<ActionResult> {
  const parsed = DraftSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [draft] = await tx<{ message_id: string; edit_distance: string | null }[]>`
      select message_id, edit_distance from draft
       where id = ${parsed.data.draftId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!draft) return fail('NOT_FOUND');

    await tx`
      update draft set status = 'accepted', updated_at = now()
       where id = ${parsed.data.draftId}`;
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, user_value)
      values (${parsed.data.mailboxId}, ${draft.message_id}, 'draft_accepted',
              ${tx.json({ edit_distance: Number(draft.edit_distance ?? 0) })})`;
    revalidatePath('/triage');
    return ok();
  });
}

export async function discardDraft(input: unknown): Promise<ActionResult> {
  const parsed = DraftSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [draft] = await tx<{ message_id: string }[]>`
      select message_id from draft
       where id = ${parsed.data.draftId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!draft) return fail('NOT_FOUND');

    await tx`
      update draft set status = 'discarded', updated_at = now()
       where id = ${parsed.data.draftId}`;
    await tx`
      insert into feedback_event (mailbox_id, message_id, kind, user_value)
      values (${parsed.data.mailboxId}, ${draft.message_id}, 'draft_discarded',
              ${tx.json({ draft_id: parsed.data.draftId })})`;
    revalidatePath('/triage');
    return ok();
  });
}

const RegenerateSchema = DraftSchema.extend({
  instruction: z.string().max(300).optional(),
});

export async function regenerateDraft(input: unknown): Promise<ActionResult> {
  const parsed = RegenerateSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [draft] = await tx<{ message_id: string }[]>`
      select message_id from draft
       where id = ${parsed.data.draftId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!draft) return fail('NOT_FOUND');

    // Regeneration replaces the row, so the existing one is retired first;
    // generate-draft skips a message that still has a live draft.
    await tx`
      update draft set status = 'discarded', updated_at = now()
       where id = ${parsed.data.draftId}`;
    await enqueueFromAction(
      tx,
      'generate-draft',
      {
        mailbox_id: parsed.data.mailboxId,
        correlation_id: actionCorrelationId('regen'),
        message_id: draft.message_id,
        ...(parsed.data.instruction === undefined
          ? {}
          : { instruction: parsed.data.instruction }),
      },
      jobKey.generateDraft(draft.message_id),
    );
    revalidatePath(`/drafts/${parsed.data.draftId}`);
    return ok();
  });
}
