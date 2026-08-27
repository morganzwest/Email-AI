'use server';
/**
 * Taxonomy screen actions. Correcting the system's understanding of a folder is
 * far higher leverage than correcting individual messages, which is why editing
 * a purpose pins it: purpose_source becomes 'user' and the profiler stops
 * overwriting it.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { FilingMode, jobKey } from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';
import { actionCorrelationId, enqueueFromAction } from '../lib/queue.ts';

const FolderSchema = z.object({
  mailboxId: z.string().uuid(),
  folderId: z.string().uuid(),
});

const EditPurposeSchema = FolderSchema.extend({ purpose: z.string().min(1).max(2000) });

export async function editFolderPurpose(input: unknown): Promise<ActionResult> {
  const parsed = EditPurposeSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx<{ purpose: string | null }[]>`
      update mail_folder set purpose = ${parsed.data.purpose}, purpose_source = 'user'
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}
       returning purpose`;
    if (rows.length === 0) return fail('NOT_FOUND');

    await tx`
      insert into feedback_event (mailbox_id, kind, system_value, user_value)
      values (${parsed.data.mailboxId}, 'folder_purpose_edited',
              ${tx.json({ folder_id: parsed.data.folderId })},
              ${tx.json({ purpose_source: 'user' })})`;
    revalidatePath('/taxonomy');
    return ok();
  });
}

const RoutingTargetSchema = FolderSchema.extend({ isRoutingTarget: z.boolean() });

export async function setRoutingTarget(input: unknown): Promise<ActionResult> {
  const parsed = RoutingTargetSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mail_folder set is_routing_target = ${parsed.data.isRoutingTarget}
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}
       returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/taxonomy');
    return ok();
  });
}

const FreezeSchema = FolderSchema.extend({ isFrozen: z.boolean() });

/** A frozen folder is pinned out of the automation entirely (manifest 7.1). */
export async function freezeFolder(input: unknown): Promise<ActionResult> {
  const parsed = FreezeSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mail_folder set is_frozen = ${parsed.data.isFrozen}
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}
       returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/taxonomy');
    return ok();
  });
}

const FolderFilingModeSchema = FolderSchema.extend({ mode: FilingMode.nullable() });

/**
 * A per-folder override, for high-confidence low-value classes such as
 * newsletters where immediate filing is safe even while the mailbox is
 * deferred (architecture spec 2.1).
 */
export async function setFolderFilingMode(input: unknown): Promise<ActionResult> {
  const parsed = FolderFilingModeSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mail_folder set filing_mode_override = ${parsed.data.mode}
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}
       returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/taxonomy');
    return ok();
  });
}

export async function reprofileFolder(input: unknown): Promise<ActionResult> {
  const parsed = FolderSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [folder] = await tx<{ id: string }[]>`
      select id from mail_folder
       where id = ${parsed.data.folderId} and mailbox_id = ${parsed.data.mailboxId}`;
    if (!folder) return fail('NOT_FOUND');

    await enqueueFromAction(
      tx,
      'profile-folder',
      {
        mailbox_id: parsed.data.mailboxId,
        correlation_id: actionCorrelationId('reprofile'),
        folder_id: parsed.data.folderId,
      },
      jobKey.profileFolder(parsed.data.folderId),
    );
    revalidatePath('/taxonomy');
    return ok();
  });
}
