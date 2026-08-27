'use server';
/**
 * Glossary and context notes. These are the two tables the web app may insert
 * into and delete from directly (manifest 5.9).
 *
 * Embeddings are the worker's: the web app never calls an embedding provider.
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { SubjectType } from '@mailtriage/contracts';
import { fail, ok, type ActionResult } from '../lib/action-result.ts';
import { withUser } from '../lib/db.ts';

const GlossarySchema = z.object({
  mailboxId: z.string().uuid(),
  id: z.string().uuid().optional(),
  term: z.string().min(1).max(120),
  aliases: z.array(z.string().min(1).max(120)).max(20).default([]),
  expansion: z.string().max(300).nullable().default(null),
  definition: z.string().max(2000).nullable().default(null),
  scope: z.enum(['global', 'domain', 'project']).default('global'),
  neverInclude: z.boolean().default(false),
});

export async function upsertGlossaryTerm(input: unknown): Promise<ActionResult> {
  const parsed = GlossarySchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');
  const d = parsed.data;

  return withUser(async (tx) => {
    await tx`
      insert into glossary_term
        (mailbox_id, term, aliases, expansion, definition, scope, never_include)
      values (${d.mailboxId}, ${d.term}, ${d.aliases}, ${d.expansion}, ${d.definition},
              ${d.scope}, ${d.neverInclude})
      on conflict (mailbox_id, term) do update set
        aliases = excluded.aliases,
        expansion = excluded.expansion,
        definition = excluded.definition,
        scope = excluded.scope,
        never_include = excluded.never_include,
        updated_at = now()`;
    revalidatePath('/knowledge');
    return ok();
  });
}

const DeleteSchema = z.object({ mailboxId: z.string().uuid(), id: z.string().uuid() });

export async function deleteGlossaryTerm(input: unknown): Promise<ActionResult> {
  const parsed = DeleteSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      delete from glossary_term
       where id = ${parsed.data.id} and mailbox_id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/knowledge');
    return ok();
  });
}

const ContextNoteSchema = z.object({
  mailboxId: z.string().uuid(),
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  subjectType: SubjectType.nullable().default(null),
  neverInclude: z.boolean().default(false),
});

export async function upsertContextNote(input: unknown): Promise<ActionResult> {
  const parsed = ContextNoteSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');
  const d = parsed.data;

  return withUser(async (tx) => {
    if (d.id) {
      const rows = await tx`
        update context_note
           set title = ${d.title}, body = ${d.body}, subject_type = ${d.subjectType},
               never_include = ${d.neverInclude}, embedding = null, updated_at = now()
         where id = ${d.id} and mailbox_id = ${d.mailboxId} returning id`;
      if (rows.length === 0) return fail('NOT_FOUND');
    } else {
      await tx`
        insert into context_note (mailbox_id, title, body, subject_type, never_include)
        values (${d.mailboxId}, ${d.title}, ${d.body}, ${d.subjectType}, ${d.neverInclude})`;
    }
    revalidatePath('/knowledge');
    return ok();
  });
}

export async function deleteContextNote(input: unknown): Promise<ActionResult> {
  const parsed = DeleteSchema.safeParse(input);
  if (!parsed.success) return fail('VALIDATION_FAILED');

  return withUser(async (tx) => {
    const rows = await tx`
      delete from context_note
       where id = ${parsed.data.id} and mailbox_id = ${parsed.data.mailboxId} returning id`;
    if (rows.length === 0) return fail('NOT_FOUND');
    revalidatePath('/knowledge');
    return ok();
  });
}
