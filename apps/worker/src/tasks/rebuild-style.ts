/**
 * Manifest section 10 and task 4.2. Rebuilds the style profile from Sent Items.
 *
 * Below STYLE_MIN_CORPUS the system falls back to the role archetype alone and
 * says so in the UI, rather than inventing a voice from a dozen messages.
 */
import {
  STYLE_CARD_SAMPLE_SIZE,
  STYLE_CORPUS_CAP,
  STYLE_MIN_CORPUS,
  STYLE_WINDOW_DAYS,
  type RecipientClass,
  type RoleArchetype,
  type StyleCard,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { getMailbox, listConnectedMailboxes } from '../db/queries/mailbox.ts';
import { saveStyleProfile } from '../db/queries/style.ts';
import { llm } from '../llm/client.ts';
import { stylePrompt, type StyleSampleMessage } from '../llm/prompts/style.v1.ts';
import { newCorrelationId } from '../obs/correlation.ts';
import { extractQuantitative, sampleEvenly, selectCorpus, type SentMessage } from '../style/extract.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

interface SentRow {
  id: string;
  subject: string | null;
  body_text: string;
  sent_at: Date;
  to_addresses: string[];
  parent_received_at: Date | null;
}

/** Archetype defaults, used when the corpus is too thin to measure a voice. */
const ARCHETYPE_DEFAULTS: Readonly<Record<RoleArchetype, { words: number; signoff: string }>> = {
  individual_contributor: { words: 110, signoff: 'Thanks' },
  manager: { words: 90, signoff: 'Thanks' },
  director: { words: 70, signoff: 'Kind regards' },
  executive: { words: 45, signoff: 'Regards' },
};

function archetypeCard(role: RoleArchetype, industry: string | null): StyleCard {
  const d = ARCHETYPE_DEFAULTS[role];
  const entry = (words: number, greeting: string, signoff: string) => ({
    greeting,
    signoff,
    target_words: words,
  });
  return {
    voice_summary: `No measured corpus yet. Falling back to the ${role} archetype${
      industry ? ` in ${industry}` : ''
    }. This will be replaced once at least ${STYLE_MIN_CORPUS} sent messages are available.`,
    characteristic_phrases: [],
    avoided_patterns: [],
    formatting: { paragraphs: '2-3 short', lists: 'only for 3+ items' },
    per_recipient_class: {
      internal: entry(Math.round(d.words * 0.7), 'Hi {first}', d.signoff),
      external_client: entry(d.words, 'Hi {first}', 'Kind regards'),
      external_supplier: entry(d.words, 'Hi {first}', d.signoff),
      unknown: entry(d.words, 'Hello {first}', 'Kind regards'),
    },
  };
}

async function classifyRecipients(
  mailboxId: string,
  ownerDomain: string,
): Promise<(addresses: string[]) => RecipientClass> {
  const rows = await sql<{ path: string; inclusion_signals: unknown }[]>`
    select path, inclusion_signals from mail_folder
     where mailbox_id = ${mailboxId}::uuid and inclusion_signals <> '[]'::jsonb`;

  const clientDomains = new Set<string>();
  const supplierDomains = new Set<string>();
  for (const row of rows) {
    const text = JSON.stringify(row.inclusion_signals).toLowerCase();
    const domains = text.match(/[a-z0-9-]+\.[a-z.]{2,}/g) ?? [];
    const path = row.path.toLowerCase();
    for (const d of domains) {
      if (path.includes('client') || path.includes('customer')) clientDomains.add(d);
      else if (path.includes('supplier') || path.includes('vendor')) supplierDomains.add(d);
    }
  }

  return (addresses) => {
    const domains = addresses
      .map((a) => a.split('@')[1]?.toLowerCase())
      .filter((d): d is string => d !== undefined);
    if (domains.length > 0 && domains.every((d) => d === ownerDomain)) return 'internal';
    if (domains.some((d) => clientDomains.has(d))) return 'external_client';
    if (domains.some((d) => supplierDomains.has(d))) return 'external_supplier';
    return 'unknown';
  };
}

async function rebuildOne(
  mailboxId: string,
  correlationId: string,
  ctx: TaskContext,
): Promise<void> {
  const mailbox = await getMailbox(sql, mailboxId);
  if (!mailbox) return;

  const rows = await sql<SentRow[]>`
    select m.id, m.subject, m.body_text, coalesce(m.sent_at, m.received_at) as sent_at,
           m.to_addresses,
           (select max(p.received_at) from message p
             where p.mailbox_id = m.mailbox_id and p.conversation_id = m.conversation_id
               and p.direction = 'inbound'
               and p.received_at < coalesce(m.sent_at, m.received_at)) as parent_received_at
      from message m
     where m.mailbox_id = ${mailboxId}::uuid
       and m.direction = 'outbound'
       and m.body_text is not null
       and coalesce(m.sent_at, m.received_at) > now() - make_interval(days => ${STYLE_WINDOW_DAYS})
     order by coalesce(m.sent_at, m.received_at) asc`;

  const ownerDomain = mailbox.upn.toLowerCase().split('@')[1] ?? '';
  const classify = await classifyRecipients(mailboxId, ownerDomain);

  const candidates: SentMessage[] = rows.map((r) => ({
    id: r.id,
    body: r.body_text,
    recipientClass: classify(r.to_addresses),
    subject: r.subject,
    sentAt: r.sent_at,
    parentReceivedAt: r.parent_received_at,
    // The normaliser already stripped quoted history, so a stored body has no
    // quote left to measure; forwards are detected from the subject line.
    quoteRatio: 0,
    isForward: /^(fw|fwd):/i.test(r.subject ?? ''),
  }));

  const corpus = sampleEvenly(selectCorpus(candidates), STYLE_CORPUS_CAP);
  const quantitative = extractQuantitative(corpus);
  const from = corpus[0]?.sentAt ?? new Date();
  const to = corpus[corpus.length - 1]?.sentAt ?? new Date();

  if (corpus.length < STYLE_MIN_CORPUS) {
    await saveStyleProfile(sql, {
      mailboxId,
      quantitative,
      card: archetypeCard(mailbox.role_archetype, mailbox.industry),
      corpusSize: corpus.length,
      corpusFrom: from.toISOString().slice(0, 10),
      corpusTo: to.toISOString().slice(0, 10),
      model: null,
      promptVersion: stylePrompt.version,
    });
    ctx.log.warn(
      { corpus: corpus.length, minimum: STYLE_MIN_CORPUS },
      'style corpus too thin, using the role archetype',
    );
    return;
  }

  const samples: StyleSampleMessage[] = sampleEvenly(corpus, STYLE_CARD_SAMPLE_SIZE).map((m) => ({
    recipientClass: m.recipientClass,
    body: m.body,
  }));

  const input = {
    quantitative,
    roleArchetype: mailbox.role_archetype,
    industry: mailbox.industry,
    samples,
  };

  const { value: card } = await llm.call({
    purpose: 'style',
    model: env.MODEL_PROFILE,
    promptVersion: stylePrompt.version,
    system: stylePrompt.system(input),
    user: stylePrompt.buildUser(input),
    tool: stylePrompt.tool,
    schema: stylePrompt.schema,
    maxTokens: stylePrompt.maxTokens,
    temperature: stylePrompt.temperature,
    mailboxId,
    correlationId,
  });

  const version = await saveStyleProfile(sql, {
    mailboxId,
    quantitative,
    card,
    corpusSize: corpus.length,
    corpusFrom: from.toISOString().slice(0, 10),
    corpusTo: to.toISOString().slice(0, 10),
    model: env.MODEL_PROFILE,
    promptVersion: stylePrompt.version,
  });

  await sql`
    update mailbox set backfill_state = 'complete', backfill_completed_at = now()
     where id = ${mailboxId}::uuid and backfill_state in ('style','profiling')`;

  ctx.log.info({ version, corpus: corpus.length }, 'style profile rebuilt');
}

async function run(payload: TaskPayload<'rebuild-style'>, ctx: TaskContext): Promise<void> {
  if (payload.mailbox_id) {
    await rebuildOne(payload.mailbox_id, payload.correlation_id, ctx);
    return;
  }
  const mailboxes = await listConnectedMailboxes(sql);
  for (const mailbox of mailboxes) {
    await enqueue(ctx.helpers, 'rebuild-style', {
      mailbox_id: mailbox.id,
      correlation_id: newCorrelationId('cron-style'),
    });
  }
  ctx.log.info({ mailboxes: mailboxes.length }, 'weekly style rebuild fanned out');
}

export default defineTask('rebuild-style', run);
