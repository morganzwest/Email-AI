/**
 * Manifest sections 9.4, 10.4 and 11. Draft generation and write-back.
 *
 * Drafting is asynchronous and lower priority than routing: a 10-minute latency
 * here is acceptable, a 10-minute routing latency is not. There is no send path.
 */
import { z } from 'zod';
import {
  AI_DRAFT_CATEGORY,
  AppError,
  CONTEXT_NOTE_MAX_TOKENS,
  CONTEXT_NOTE_TOP_K,
  CHARS_PER_TOKEN,
  DRAFT_THREAD_TURNS,
  MAX_DRAFTS_PER_MAILBOX_PER_HOUR,
  type DraftOutput,
  type RecipientClass,
  type ReplyMode,
  type StyleClassEntry,
  type TaskPayload,
  wordCount,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { getMailbox } from '../db/queries/mailbox.ts';
import { getMessage } from '../db/queries/message.ts';
import { getActiveStyle } from '../db/queries/style.ts';
import { assembleDraftHtml, validateDraft } from '../draft/assemble.ts';
import { createGraphClient, type GraphClient } from '../graph/client.ts';
import { llm } from '../llm/client.ts';
import { drafterPrompt, type DraftInput, type DraftThreadTurn } from '../llm/prompts/drafter.v1.ts';
import { embed, embedInputFor, toVectorLiteral } from '../llm/embeddings.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

const HOUR_SECONDS = 3600;
const DEFAULT_TARGET_WORDS = 80;
const DEFAULT_SENTENCE_RANGE = '3-5';

const ReplyDraftSchema = z.object({
  id: z.string(),
  body: z.object({ contentType: z.string().optional(), content: z.string().optional() }).optional(),
  conversationId: z.string().nullable().optional(),
});

/** internal when the domain matches the owner's; otherwise the folder profile decides. */
async function recipientClassFor(
  mailboxId: string,
  ownerDomain: string,
  address: string,
): Promise<RecipientClass> {
  const domain = address.split('@')[1]?.toLowerCase() ?? '';
  if (domain === ownerDomain) return 'internal';

  const [note] = await sql<{ subject_type: string | null }[]>`
    select subject_type from context_note
     where mailbox_id = ${mailboxId}::uuid and body ilike ${'%' + domain + '%'}
       and subject_type in ('client','project') limit 1`;
  if (note?.subject_type === 'client') return 'external_client';

  const [folder] = await sql<{ path: string }[]>`
    select path from mail_folder
     where mailbox_id = ${mailboxId}::uuid
       and inclusion_signals::text ilike ${'%' + domain + '%'} limit 1`;
  if (folder) {
    const path = folder.path.toLowerCase();
    if (path.includes('client') || path.includes('customer')) return 'external_client';
    if (path.includes('supplier') || path.includes('vendor')) return 'external_supplier';
  }
  return 'unknown';
}

async function loadThread(
  mailboxId: string,
  conversationId: string | null,
  ownerAddress: string,
): Promise<DraftThreadTurn[]> {
  if (!conversationId) return [];
  const rows = await sql<
    { from_address: string | null; from_name: string | null; received_at: Date | null; body_text: string | null }[]
  >`
    select from_address, from_name, coalesce(received_at, sent_at) as received_at, body_text
      from message
     where mailbox_id = ${mailboxId}::uuid and conversation_id = ${conversationId}
       and body_text is not null
     order by coalesce(received_at, sent_at) desc
     limit ${DRAFT_THREAD_TURNS}`;

  return rows
    .reverse()
    .map((r) => ({
      sender: r.from_name ?? r.from_address ?? 'unknown',
      role: (r.from_address?.toLowerCase() === ownerAddress ? 'owner' : 'correspondent') as
        | 'owner'
        | 'correspondent',
      date: (r.received_at ?? new Date()).toISOString().slice(0, 16).replace('T', ' '),
      body: r.body_text ?? '',
    }));
}

/** Exact string match first, vector similarity second: matching is the cheap path. */
async function retrieveGlossary(mailboxId: string, bodyText: string) {
  const rows = await sql<
    { term: string; expansion: string | null; definition: string | null; aliases: string[] }[]
  >`
    select term, expansion, definition, aliases from glossary_term
     where mailbox_id = ${mailboxId}::uuid and not never_include`;
  const lower = bodyText.toLowerCase();
  return rows
    .filter(
      (r) =>
        lower.includes(r.term.toLowerCase()) ||
        r.aliases.some((a) => lower.includes(a.toLowerCase())),
    )
    .map((r) => ({ term: r.term, expansion: r.expansion, definition: r.definition }));
}

async function retrieveContextNotes(mailboxId: string, bodyText: string, subject: string | null) {
  const [embedding] = await embed([embedInputFor(subject, bodyText)], 'query');
  if (!embedding) return [];
  const rows = await sql<{ title: string; body: string }[]>`
    select title, body from context_note
     where mailbox_id = ${mailboxId}::uuid and not never_include and embedding is not null
     order by embedding <=> ${toVectorLiteral(embedding.vector)}::halfvec
     limit ${CONTEXT_NOTE_TOP_K}`;

  const cap = CONTEXT_NOTE_MAX_TOKENS * CHARS_PER_TOKEN;
  const out: { title: string; body: string }[] = [];
  let used = 0;
  for (const row of rows) {
    const size = row.title.length + row.body.length;
    if (used + size > cap) break;
    used += size;
    out.push(row);
  }
  return out;
}

function classEntry(
  entry: StyleClassEntry | undefined,
): { greeting: string; signoff: string; targetWords: number; sentenceRange: string; listsAllowed: boolean } {
  return {
    greeting: entry?.greeting ?? 'Hi {first}',
    signoff: entry?.signoff ?? 'Thanks',
    targetWords: entry?.target_words ?? DEFAULT_TARGET_WORDS,
    sentenceRange: entry?.sentence_range ?? DEFAULT_SENTENCE_RANGE,
    listsAllowed: entry?.lists_allowed ?? false,
  };
}

async function writeBackToOutlook(
  graph: GraphClient,
  input: {
    mailboxId: string;
    messageId: string;
    graphMessageId: string;
    replyMode: ReplyMode;
    bodyText: string;
    signatureHtml: string | null;
  },
): Promise<{ draftGraphId: string; bodyHtml: string }> {
  const endpoint = input.replyMode === 'reply_all' ? 'createReplyAll' : 'createReply';
  // createReply is what preserves conversationId and the reference headers;
  // never compose a fresh message.
  const reply = await graph.post(
    `/me/messages/${input.graphMessageId}/${endpoint}`,
    {},
    ReplyDraftSchema,
  );

  const bodyHtml = assembleDraftHtml({
    replyHtml: reply.body?.content ?? '<html><body></body></html>',
    generatedBody: input.bodyText,
    signatureHtml: input.signatureHtml,
  });

  await graph.patch(
    `/me/messages/${reply.id}`,
    { body: { contentType: 'html', content: bodyHtml } },
    z.object({ id: z.string() }),
  );
  // Visually distinct in Outlook, and never marked as sent.
  await graph.patch(
    `/me/messages/${reply.id}`,
    { categories: [AI_DRAFT_CATEGORY] },
    z.object({ id: z.string() }),
  );

  return { draftGraphId: reply.id, bodyHtml };
}

async function run(payload: TaskPayload<'generate-draft'>, ctx: TaskContext): Promise<void> {
  const mailbox = await getMailbox(sql, payload.mailbox_id);
  const message = await getMessage(sql, payload.mailbox_id, payload.message_id);
  if (!mailbox || !message || message.is_deleted) return;
  if (!mailbox.drafting_enabled || mailbox.automation_mode === 'shadow') {
    ctx.log.info('drafting disabled or mailbox in shadow, skipping');
    return;
  }

  const [existing] = await sql<{ id: string }[]>`
    select id from draft
     where mailbox_id = ${payload.mailbox_id}::uuid and message_id = ${payload.message_id}::uuid
       and status <> 'failed'`;
  if (existing) {
    ctx.log.debug('draft already exists on this message');
    return;
  }

  const [usage] = await sql<{ bump_usage_window: string }[]>`
    select bump_usage_window(${payload.mailbox_id}::uuid, 'drafts', 1, ${HOUR_SECONDS})`;
  if (Number(usage?.bump_usage_window ?? 0) > MAX_DRAFTS_PER_MAILBOX_PER_HOUR) {
    await sql`select bump_usage_window(${payload.mailbox_id}::uuid, 'drafts', -1, ${HOUR_SECONDS})`;
    throw new AppError(
      'CONFLICT',
      'Hourly draft cap reached for this mailbox',
      { mailbox_id: payload.mailbox_id },
      true,
    );
  }

  const style = await getActiveStyle(sql, payload.mailbox_id);
  if (!style) {
    ctx.log.warn('no active style profile, deferring drafting until one exists');
    return;
  }

  const ownerAddress = mailbox.upn.toLowerCase();
  const ownerDomain = ownerAddress.split('@')[1] ?? '';
  const recipientAddress = message.from_address ?? '';
  if (recipientAddress === '') {
    ctx.log.warn('message has no sender address, cannot draft a reply');
    return;
  }

  const recipientClass = await recipientClassFor(payload.mailbox_id, ownerDomain, recipientAddress);
  const targets = classEntry(style.effective.per_recipient_class[recipientClass]);
  const thread = await loadThread(payload.mailbox_id, message.conversation_id, ownerAddress);
  const threadText = thread.map((t) => t.body).join('\n');

  const [relationship] = await sql<{ exchanged: string; mean_words: string | null }[]>`
    select count(*) as exchanged, avg(array_length(regexp_split_to_array(body_text, '\\s+'), 1)) as mean_words
      from message
     where mailbox_id = ${payload.mailbox_id}::uuid
       and (from_address = ${recipientAddress}::citext
            or ${recipientAddress}::citext = any(to_addresses))`;

  const draftInput: DraftInput = {
    styleCard: style.effective,
    roleArchetype: mailbox.role_archetype,
    industry: mailbox.industry,
    recipientName: message.from_name,
    recipientAddress,
    recipientClass,
    exchangeCount: Number(relationship?.exchanged ?? 0),
    medianReplyMinutes: null,
    meanWordsToRecipient: relationship?.mean_words ? Number(relationship.mean_words) : null,
    actionSummary: await actionSummaryFor(payload.mailbox_id, payload.message_id),
    greeting: targets.greeting,
    signoff: targets.signoff,
    targetWords: targets.targetWords,
    sentenceRange: targets.sentenceRange,
    listsAllowed: targets.listsAllowed,
    glossary: await retrieveGlossary(payload.mailbox_id, message.body_text ?? ''),
    contextNotes: await retrieveContextNotes(
      payload.mailbox_id,
      message.body_text ?? '',
      message.subject,
    ),
    thread,
    ...(payload.instruction === undefined ? {} : { instruction: payload.instruction }),
  };

  const generated = await generateWithValidation(draftInput, {
    mailboxId: payload.mailbox_id,
    correlationId: payload.correlation_id,
    threadText,
    targets,
    log: ctx.log,
  });

  if (!generated) {
    await sql`
      insert into draft (mailbox_id, message_id, conversation_id, reply_mode, body_text,
                         body_html, word_count, model, prompt_version, style_profile_version, status)
      values (${payload.mailbox_id}::uuid, ${payload.message_id}::uuid, ${message.conversation_id},
              'reply', '', '', 0, ${'unknown'}, ${drafterPrompt.version}, ${style.version}, 'failed')
      on conflict (mailbox_id, message_id) do update set status = 'failed', updated_at = now()`;
    return;
  }

  // Reply-all when the original had two or more recipients besides the owner
  // and the routing stage did not mark it a private response.
  const otherRecipients = [...message.to_addresses, ...message.cc_addresses].filter(
    (a) => a.toLowerCase() !== ownerAddress,
  );
  const replyMode: ReplyMode =
    otherRecipients.length >= 2 && !generated.output.flags.includes('out_of_scope')
      ? 'reply_all'
      : 'reply';

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  const written = await writeBackToOutlook(graph, {
    mailboxId: payload.mailbox_id,
    messageId: payload.message_id,
    graphMessageId: message.graph_id,
    replyMode,
    bodyText: generated.output.body,
    signatureHtml: mailbox.signature_html,
  });

  await sql.begin(async (tx) => {
    await tx`
      insert into draft (mailbox_id, message_id, conversation_id, graph_draft_id, reply_mode,
                         body_text, body_html, word_count, gaps, model, prompt_version,
                         style_profile_version, status, input_tokens, cached_tokens,
                         output_tokens, latency_ms)
      values (${payload.mailbox_id}::uuid, ${payload.message_id}::uuid, ${message.conversation_id},
              ${written.draftGraphId}, ${replyMode}, ${generated.output.body}, ${written.bodyHtml},
              ${wordCount(generated.output.body)}, ${tx.json(generated.output.gaps)},
              ${generated.model}, ${drafterPrompt.version}, ${style.version}, 'written_to_outlook',
              ${generated.usage.input}, ${generated.usage.cached}, ${generated.usage.output},
              ${generated.usage.latency})
      on conflict (mailbox_id, message_id) do update set
        graph_draft_id = excluded.graph_draft_id,
        body_text = excluded.body_text,
        body_html = excluded.body_html,
        word_count = excluded.word_count,
        gaps = excluded.gaps,
        status = 'written_to_outlook',
        updated_at = now()`;
    await tx`
      insert into audit_log (mailbox_id, actor, action, entity_type, entity_id, after, reversible)
      values (${payload.mailbox_id}::uuid, 'system', 'write_draft', 'draft', ${written.draftGraphId},
              ${tx.json({ reply_mode: replyMode, message_id: payload.message_id })}, true)`;
  });

  ctx.log.info(
    {
      message_id: payload.message_id,
      reply_mode: replyMode,
      words: wordCount(generated.output.body),
      gaps: generated.output.gaps.length,
      flags: generated.output.flags,
      model: generated.model,
    },
    'draft written to Outlook',
  );
}

async function actionSummaryFor(mailboxId: string, messageId: string): Promise<string> {
  const [row] = await sql<{ summary: string }[]>`
    select summary from action_item
     where mailbox_id = ${mailboxId}::uuid and message_id = ${messageId}::uuid limit 1`;
  return row?.summary ?? 'Reply appropriately to the most recent message in this thread.';
}

interface GenerationResult {
  readonly output: DraftOutput;
  readonly model: string;
  readonly usage: { input: number; cached: number; output: number; latency: number };
}

/**
 * One regeneration is permitted on validation failure, and one escalation to
 * the high-stakes model when the draft touches a commitment or a negotiation
 * (manifest 9.4).
 */
async function generateWithValidation(
  input: DraftInput,
  ctx: {
    mailboxId: string;
    correlationId: string;
    threadText: string;
    targets: { greeting: string; signoff: string; targetWords: number };
    log: TaskContext['log'];
  },
): Promise<GenerationResult | null> {
  const call = async (model: string): Promise<GenerationResult> => {
    const { value, usage } = await llm.call({
      purpose: 'draft',
      model,
      promptVersion: drafterPrompt.version,
      system: drafterPrompt.system(input),
      user: drafterPrompt.buildUser(input),
      tool: drafterPrompt.tool,
      schema: drafterPrompt.schema,
      maxTokens: drafterPrompt.maxTokens,
      temperature: drafterPrompt.temperature,
      mailboxId: ctx.mailboxId,
      correlationId: ctx.correlationId,
    });
    return {
      output: value,
      model,
      usage: {
        input: usage.inputTokens,
        cached: usage.cachedReadTokens,
        output: usage.outputTokens,
        latency: usage.durationMs,
      },
    };
  };

  let attempt = await call(env.MODEL_DRAFT);

  const highStakes =
    attempt.output.flags.includes('commitment_requested') ||
    attempt.output.flags.includes('negotiation');
  if (highStakes) {
    ctx.log.info({ flags: attempt.output.flags }, 'high-stakes draft, escalating model');
    attempt = await call(env.MODEL_DRAFT_HIGH_STAKES);
  }

  let validation = validateDraft({
    output: attempt.output,
    targetWords: ctx.targets.targetWords,
    greeting: ctx.targets.greeting,
    signoff: ctx.targets.signoff,
    threadText: ctx.threadText,
  });

  if (!validation.ok) {
    ctx.log.warn({ failures: validation.failures }, 'draft failed post-validation, regenerating once');
    attempt = await call(highStakes ? env.MODEL_DRAFT_HIGH_STAKES : env.MODEL_DRAFT);
    validation = validateDraft({
      output: attempt.output,
      targetWords: ctx.targets.targetWords,
      greeting: ctx.targets.greeting,
      signoff: ctx.targets.signoff,
      threadText: ctx.threadText,
    });
  }

  if (!validation.ok) {
    ctx.log.error({ failures: validation.failures }, 'draft rejected after one regeneration');
    return null;
  }
  return attempt;
}

export default defineTask('generate-draft', run);
