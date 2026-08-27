/**
 * Manifest task 2.3. Hydrate one message, normalise it, embed it, and enqueue
 * classification.
 *
 * Idempotent by construction: the upsert is keyed on
 * (mailbox_id, internet_message_id) and short-circuits when change_key matches,
 * so a message arriving via webhook and again via delta within the same minute
 * produces exactly one classification job.
 */
import { jobKey, type MessageClass, type TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { getFolderByGraphId } from '../db/queries/folder.ts';
import { getMailbox, learnedAutomatedDomains } from '../db/queries/mailbox.ts';
import { senderPriorBodies, upsertMessage } from '../db/queries/message.ts';
import { bumpSenderStat } from '../db/queries/folder.ts';
import { createGraphClient } from '../graph/client.ts';
import { MESSAGE_FULL_SELECT, MessageFullSchema, type GraphMessageFull } from '../graph/types.ts';
import { embed, embedInputFor, toVectorLiteral } from '../llm/embeddings.ts';
import { detectMessageClass, RETAINED_HEADERS } from '../pipeline/message-class.ts';
import { normalise } from '../pipeline/normalise.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

function addressOf(recipient: { emailAddress?: { address?: string } } | null | undefined): string | null {
  return recipient?.emailAddress?.address?.toLowerCase() ?? null;
}

function domainOf(address: string | null): string | null {
  if (!address) return null;
  return address.split('@')[1]?.toLowerCase() ?? null;
}

/** conversationIndex is base64; each 5-byte block after the 22-byte header is a reply. */
export function conversationDepth(conversationIndex: string | null | undefined): number | null {
  if (!conversationIndex) return null;
  const bytes = Buffer.from(conversationIndex, 'base64').length;
  if (bytes < 22) return null;
  return 1 + Math.floor((bytes - 22) / 5);
}

function retainHeaders(message: GraphMessageFull): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of message.internetMessageHeaders ?? []) {
    const name = h.name.toLowerCase();
    if ((RETAINED_HEADERS as readonly string[]).includes(name) && h.value) {
      out[name] = h.value;
    }
  }
  return out;
}

async function run(payload: TaskPayload<'ingest-message'>, ctx: TaskContext): Promise<void> {
  const mailbox = await getMailbox(sql, payload.mailbox_id);
  if (!mailbox || mailbox.connection_status !== 'connected') {
    ctx.log.warn('mailbox is not connected, dropping ingest');
    return;
  }

  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  const message = await graph.get(
    `/me/messages/${payload.graph_id}?$select=${MESSAGE_FULL_SELECT}`,
    MessageFullSchema,
    { preferBodyText: true, timezone: mailbox.timezone },
  );

  const fromAddress = addressOf(message.from) ?? addressOf(message.sender);
  const fromDomain = domainOf(fromAddress);
  const ownAddress = mailbox.upn.toLowerCase();
  const toAddresses = (message.toRecipients ?? [])
    .map(addressOf)
    .filter((a): a is string => a !== null);
  const ccAddresses = (message.ccRecipients ?? [])
    .map(addressOf)
    .filter((a): a is string => a !== null);

  const direction = fromAddress === ownAddress ? 'outbound' : 'inbound';
  const headers = retainHeaders(message);

  const priorBodies =
    fromAddress === null ? [] : await senderPriorBodies(sql, payload.mailbox_id, fromAddress);
  const rawBody = message.body?.content ?? message.bodyPreview ?? '';
  const contentType = (message.body?.contentType ?? 'text').toLowerCase() === 'html' ? 'html' : 'text';
  const normalised = normalise(rawBody, contentType, { senderPriorBodies: priorBodies });

  const messageClass: MessageClass =
    direction === 'outbound'
      ? 'human'
      : detectMessageClass({
          fromAddress,
          fromDomain,
          headers,
          learnedAutomatedDomains: await learnedAutomatedDomains(sql, payload.mailbox_id),
        });

  const folder = message.parentFolderId
    ? await getFolderByGraphId(sql, payload.mailbox_id, message.parentFolderId)
    : null;

  const { id, changed } = await upsertMessage(sql, {
    mailboxId: payload.mailbox_id,
    graphId: message.id,
    changeKey: message.changeKey ?? null,
    internetMessageId: message.internetMessageId ?? message.id,
    conversationId: message.conversationId ?? null,
    conversationIndex: message.conversationIndex ?? null,
    conversationDepth: conversationDepth(message.conversationIndex),
    folderId: folder?.id ?? null,
    folderPath: folder?.path ?? null,
    direction,
    subject: message.subject ?? null,
    fromAddress,
    fromName: message.from?.emailAddress?.name ?? null,
    fromDomain,
    toAddresses,
    ccAddresses,
    userInTo: toAddresses.includes(ownAddress),
    userInCc: ccAddresses.includes(ownAddress),
    receivedAt: message.receivedDateTime ? new Date(message.receivedDateTime) : null,
    sentAt: message.sentDateTime ? new Date(message.sentDateTime) : null,
    isRead: message.isRead ?? false,
    isDraft: message.isDraft ?? false,
    hasAttachments: message.hasAttachments ?? false,
    importance: message.importance ?? null,
    flagStatus: message.flag?.flagStatus ?? null,
    inferenceClass: message.inferenceClassification ?? null,
    categories: message.categories ?? [],
    webLink: message.webLink ?? null,
    bodyText: normalised.text,
    bodyHash: normalised.hash,
    bodyTokens: normalised.tokens,
    language: normalised.language,
    headerFlags: headers,
    messageClass,
    retentionDays: mailbox.body_retention_days,
  });

  // Sender statistics feed prefilter rules R4 and R5 and are maintained
  // incrementally here, fully on the weekly profile refresh.
  if (folder && direction === 'inbound') {
    await bumpSenderStat(sql, {
      mailboxId: payload.mailbox_id,
      folderId: folder.id,
      address: fromAddress,
      domain: fromDomain,
    });
  }

  if (!changed) {
    ctx.log.debug({ message_id: id }, 'change_key unchanged, no reclassification');
    return;
  }

  const [embedding] = await embed(
    [embedInputFor(message.subject ?? null, normalised.text)],
    'document',
  );
  if (embedding) {
    await sql`
      insert into message_embedding (mailbox_id, message_id, embedding, model)
      values (${payload.mailbox_id}::uuid, ${id}::uuid,
              ${toVectorLiteral(embedding.vector)}::halfvec, ${embedding.model})
      on conflict (mailbox_id, message_id)
        do update set embedding = excluded.embedding, model = excluded.model, created_at = now()`;
  }

  // Outbound mail feeds the style corpus and is never routed (rule R2), so it
  // does not need a classification job at all.
  if (direction === 'outbound') return;

  await enqueue(ctx.helpers, 
    'classify-message',
    { mailbox_id: payload.mailbox_id, correlation_id: payload.correlation_id, message_id: id },
    { jobKey: jobKey.classifyMessage(id), jobKeyMode: 'preserve_run_at' },
  );

  ctx.log.info(
    {
      message_id: id,
      source: payload.source,
      message_class: messageClass,
      body_chars: normalised.text.length,
      body_hash: normalised.hash.slice(0, 12),
      stripped_chars: normalised.strippedChars,
    },
    'message ingested',
  );
}

export default defineTask('ingest-message', run);
