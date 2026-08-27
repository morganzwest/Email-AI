'use server';
/**
 * Voice screen actions. Every style field is overridable and an override is
 * permanent, not a suggestion: it survives every rebuild (manifest 10.4).
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { RoleArchetype, StyleOverridesSchema, jobKey } from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';
import { actionCorrelationId, enqueueFromAction } from '../lib/queue.ts';

const MailboxSchema = z.object({ mailboxId: z.string().uuid() });

export async function setRoleArchetype(input: unknown): Promise<ActionResult> {
  const parsed = MailboxSchema.extend({ role: RoleArchetype }).safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set role_archetype = ${parsed.data.role}
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/voice');
    return ok();
  });
}

export async function setIndustry(input: unknown): Promise<ActionResult> {
  const parsed = MailboxSchema.extend({
    industry: z.string().max(120).nullable(),
  }).safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set industry = ${parsed.data.industry}
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/voice');
    return ok();
  });
}

const OverrideSchema = MailboxSchema.extend({ overrides: StyleOverridesSchema });

/** The override is merged over the generated card at draft time, never into it. */
export async function overrideStyleField(input: unknown): Promise<ActionResult> {
  const parsed = OverrideSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx<{ id: string; user_overrides: unknown }[]>`
      select id, user_overrides from style_profile
       where mailbox_id = ${parsed.data.mailboxId} and is_active`;
    const profile = rows[0];
    if (!profile) return fail('NOT_FOUND', 'No active style profile yet');

    const existing = StyleOverridesSchema.safeParse(profile.user_overrides ?? {});
    const merged = {
      ...(existing.success ? existing.data : {}),
      ...parsed.data.overrides,
      per_recipient_class: {
        ...(existing.success ? (existing.data.per_recipient_class ?? {}) : {}),
        ...(parsed.data.overrides.per_recipient_class ?? {}),
      },
    };

    await tx`
      update style_profile set user_overrides = ${tx.json(merged)} where id = ${profile.id}`;
    await tx`
      insert into feedback_event (mailbox_id, kind, user_value)
      values (${parsed.data.mailboxId}, 'style_overridden', ${tx.json(parsed.data.overrides)})`;
    revalidatePath('/voice');
    return ok();
  });
}

export async function rebuildStyle(input: unknown): Promise<ActionResult> {
  const parsed = MailboxSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const [mailbox] = await tx<{ id: string }[]>`
      select id from mailbox where id = ${parsed.data.mailboxId}`;
    if (!mailbox) return fail('NOT_FOUND');

    await enqueueFromAction(
      tx,
      'rebuild-style',
      { mailbox_id: parsed.data.mailboxId, correlation_id: actionCorrelationId('style') },
      jobKey.rebuildStyle(parsed.data.mailboxId),
    );
    revalidatePath('/voice');
    return ok();
  });
}

const SignatureSchema = MailboxSchema.extend({
  html: z.string().max(20_000),
  text: z.string().max(4000),
});

/**
 * The stored HTML is sanitised again in the worker before it is written into a
 * draft, so this is the convenience validation, not the security boundary.
 */
export async function saveSignature(input: unknown): Promise<ActionResult> {
  const parsed = SignatureSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');
  if (/<script|javascript:|on\w+\s*=/i.test(parsed.data.html)) {
    return fail('VALIDATION_FAILED', 'Signature contains script content');
  }

  return withUser(async (tx) => {
    const rows = await tx`
      update mailbox set signature_html = ${parsed.data.html}, signature_text = ${parsed.data.text}
       where id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/knowledge');
    return ok();
  });
}
