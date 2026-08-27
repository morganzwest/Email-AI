'use server';
/**
 * Mailbox settings, manifest 12.2. Every action validates with Zod, then runs
 * inside withUser so RLS applies; the explicit ownership check on the returned
 * row is defence in depth, not the primary control.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  AutomationMode,
  FilingMode,
  RoleArchetype,
  jobKey,
} from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';
import { requireSession } from '../lib/session.ts';
import { actionCorrelationId, enqueueFromAction } from '../lib/queue.ts';

const MailboxIdSchema = z.object({ mailboxId: z.string().uuid() });

const UpdateFilingModeSchema = MailboxIdSchema.extend({ mode: FilingMode });

export async function updateFilingMode(input: unknown): Promise<ActionResult> {
  const parsed = UpdateFilingModeSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set filing_mode = ${parsed.data.mode}
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/settings');
    return ok();
  });
}

const UpdateRetentionSchema = MailboxIdSchema.extend({
  days: z.coerce.number().int().min(14).max(90),
});

/**
 * Lowering the value is destructive and irreversible: the trigger in migration
 * 0009 recomputes purge_bodies_after immediately and the next nightly sweep
 * deletes anything already past the new window. Raising it applies forward only.
 */
export async function updateRetention(input: unknown): Promise<ActionResult> {
  const parsed = UpdateRetentionSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set body_retention_days = ${parsed.data.days}
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/settings');
    return ok();
  });
}

const UpdateSettingsSchema = MailboxIdSchema.extend({
  timezone: z.string().min(1).optional(),
  industry: z.string().max(120).nullable().optional(),
  roleArchetype: RoleArchetype.optional(),
  draftingEnabled: z.boolean().optional(),
});

export async function updateSettings(input: unknown): Promise<ActionResult> {
  const parsed = UpdateSettingsSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');
  const { mailboxId, timezone, industry, roleArchetype, draftingEnabled } = parsed.data;

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox
         set timezone = coalesce(${timezone ?? null}, timezone),
             industry = ${industry === undefined ? tx`industry` : industry},
             role_archetype = coalesce(${roleArchetype ?? null}, role_archetype),
             drafting_enabled = coalesce(${draftingEnabled ?? null}, drafting_enabled)
       where id = ${mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/settings');
    revalidatePath('/voice');
    return ok();
  });
}

const PromoteSchema = MailboxIdSchema.extend({ mode: AutomationMode });

/**
 * Trust is earned per mailbox, not per product: promotion out of shadow is
 * gated on the mailbox having actually finished its shadow period.
 */
export async function promoteAutomationMode(input: unknown): Promise<ActionResult> {
  const parsed = PromoteSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [mailbox] = await tx<{ shadow_until: Date | null; automation_mode: string }[]>`
      select shadow_until, automation_mode from mailbox where id = ${parsed.data.mailboxId}`;
    if (!mailbox) return fail('NOT_FOUND');

    const stillShadowed = mailbox.shadow_until !== null && mailbox.shadow_until > new Date();
    if (parsed.data.mode !== 'shadow' && stillShadowed) {
      return fail('CONFLICT', 'The shadow period has not finished for this mailbox');
    }

    await tx`
      update mailbox set automation_mode = ${parsed.data.mode}
       where id = ${parsed.data.mailboxId}`;
    await tx`
      insert into audit_log (mailbox_id, actor, action, entity_type, entity_id, before, after)
      values (${parsed.data.mailboxId}, 'user', 'promote_automation_mode', 'mailbox',
              ${parsed.data.mailboxId}, ${tx.json({ mode: mailbox.automation_mode })},
              ${tx.json({ mode: parsed.data.mode })})`;
    revalidatePath('/settings');
    return ok();
  });
}

export async function connectMailbox(): Promise<ActionResult> {
  // No input to validate: the only identity that matters is the session's, and
  // trusting a client-supplied user id here would let one user link another's
  // account. Only the worker may insert into mailbox (manifest 5.9), so this
  // action asks and the link-mailbox task answers.
  const session = await requireSession();
  return withUser(async (tx) => {
    await enqueueFromAction(
      tx,
      'link-mailbox',
      { user_id: session.user.id, correlation_id: actionCorrelationId('link') },
      jobKey.linkMailbox(session.user.id),
    );
    revalidatePath('/connect');
    return ok();
  });
}

/**
 * Disconnect and erase. The cascade removes every row; the worker revokes the
 * Graph subscription and the refresh token, which deleting the row alone would
 * not do (architecture spec 14).
 */
export async function disconnectMailbox(input: unknown): Promise<ActionResult> {
  const parsed = MailboxIdSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set connection_status = 'disconnected'
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');

    await tx`
      insert into audit_log (mailbox_id, actor, action, entity_type, entity_id)
      values (${parsed.data.mailboxId}, 'user', 'disconnect_mailbox', 'mailbox',
              ${parsed.data.mailboxId})`;
    // The erase itself is the worker's: it revokes the subscription and the
    // refresh token before dropping the row, in that order.
    await enqueueFromAction(
      tx,
      'disconnect-mailbox',
      { mailbox_id: parsed.data.mailboxId, correlation_id: actionCorrelationId('disconnect') },
      jobKey.disconnectMailbox(parsed.data.mailboxId),
    );
    revalidatePath('/settings');
    return ok();
  });
}
