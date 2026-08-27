/** Typed message queries: upsert, thread lookups, and the classification inputs. */
import type { Direction, MessageClass } from '@mailtriage/contracts';
import type { Db } from '../index.ts';

export interface MessageRow {
  id: string;
  mailbox_id: string;
  graph_id: string;
  change_key: string | null;
  internet_message_id: string;
  conversation_id: string | null;
  conversation_depth: number | null;
  folder_id: string | null;
  folder_path_at_ingest: string | null;
  direction: Direction;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  from_domain: string | null;
  to_addresses: string[];
  cc_addresses: string[];
  recipient_count: number;
  user_in_to: boolean;
  user_in_cc: boolean;
  received_at: Date | null;
  sent_at: Date | null;
  is_read: boolean;
  read_at: Date | null;
  is_draft: boolean;
  has_attachments: boolean;
  importance: string | null;
  flag_status: string | null;
  categories: string[];
  web_link: string | null;
  body_text: string | null;
  body_hash: string | null;
  body_tokens: number | null;
  language: string | null;
  message_class: MessageClass;
  is_deleted: boolean;
}

const COLUMNS = `
  id, mailbox_id, graph_id, change_key, internet_message_id, conversation_id,
  conversation_depth, folder_id, folder_path_at_ingest, direction, subject,
  from_address, from_name, from_domain, to_addresses, cc_addresses, recipient_count,
  user_in_to, user_in_cc, received_at, sent_at, is_read, read_at, is_draft,
  has_attachments, importance, flag_status, categories, web_link, body_text,
  body_hash, body_tokens, language, message_class, is_deleted`;

export async function getMessage(
  db: Db,
  mailboxId: string,
  messageId: string,
): Promise<MessageRow | null> {
  const [row] = await db<MessageRow[]>`
    select ${db.unsafe(COLUMNS)} from message
     where mailbox_id = ${mailboxId}::uuid and id = ${messageId}::uuid`;
  return row ?? null;
}

export async function getMessageByGraphId(
  db: Db,
  mailboxId: string,
  graphId: string,
): Promise<MessageRow | null> {
  const [row] = await db<MessageRow[]>`
    select ${db.unsafe(COLUMNS)} from message
     where mailbox_id = ${mailboxId}::uuid and graph_id = ${graphId}`;
  return row ?? null;
}

export interface UpsertMessageInput {
  readonly mailboxId: string;
  readonly graphId: string;
  readonly changeKey: string | null;
  readonly internetMessageId: string;
  readonly conversationId: string | null;
  readonly conversationIndex: string | null;
  readonly conversationDepth: number | null;
  readonly folderId: string | null;
  readonly folderPath: string | null;
  readonly direction: Direction;
  readonly subject: string | null;
  readonly fromAddress: string | null;
  readonly fromName: string | null;
  readonly fromDomain: string | null;
  readonly toAddresses: string[];
  readonly ccAddresses: string[];
  readonly userInTo: boolean;
  readonly userInCc: boolean;
  readonly receivedAt: Date | null;
  readonly sentAt: Date | null;
  readonly isRead: boolean;
  readonly isDraft: boolean;
  readonly hasAttachments: boolean;
  readonly importance: string | null;
  readonly flagStatus: string | null;
  readonly inferenceClass: string | null;
  readonly categories: string[];
  readonly webLink: string | null;
  readonly bodyText: string | null;
  readonly bodyHash: string | null;
  readonly bodyTokens: number | null;
  readonly language: string | null;
  readonly headerFlags: Record<string, string>;
  readonly messageClass: MessageClass;
  readonly retentionDays: number;
}

export interface UpsertResult {
  readonly id: string;
  /** False when change_key matched and nothing needed rewriting. */
  readonly changed: boolean;
}

/**
 * Manifest 5.5 and 8.9. Keyed on (mailbox_id, internet_message_id) with
 * graph_id secondary; change_key short-circuits no-op updates so a message that
 * arrives via webhook and again via delta produces exactly one classify job.
 */
export async function upsertMessage(db: Db, input: UpsertMessageInput): Promise<UpsertResult> {
  const purgeAfter =
    input.receivedAt === null
      ? null
      : new Date(input.receivedAt.getTime() + input.retentionDays * 86_400_000);

  // RETURNING cannot see the pre-update row, so the change_key comparison that
  // short-circuits no-op updates happens here. ON CONFLICT still resolves the
  // race; the worst case is one redundant classify enqueue, which the job_key
  // collapses (manifest 3.5).
  const [existing] = await db<{ change_key: string | null }[]>`
    select change_key from message
     where mailbox_id = ${input.mailboxId}::uuid
       and internet_message_id = ${input.internetMessageId}`;

  const [row] = await db<{ id: string }[]>`
    insert into message (
      mailbox_id, graph_id, change_key, internet_message_id, conversation_id,
      conversation_index, conversation_depth, folder_id, folder_path_at_ingest,
      direction, subject, from_address, from_name, from_domain, to_addresses,
      cc_addresses, recipient_count, user_in_to, user_in_cc, received_at, sent_at,
      is_read, read_at, is_draft, has_attachments, importance, flag_status,
      inference_class, categories, web_link, body_text, body_hash, body_tokens,
      language, header_flags, message_class, purge_bodies_after)
    values (
      ${input.mailboxId}::uuid, ${input.graphId}, ${input.changeKey}, ${input.internetMessageId},
      ${input.conversationId}, ${input.conversationIndex}, ${input.conversationDepth},
      ${input.folderId}, ${input.folderPath}, ${input.direction}, ${input.subject},
      ${input.fromAddress}, ${input.fromName}, ${input.fromDomain},
      ${input.toAddresses}::citext[], ${input.ccAddresses}::citext[],
      ${input.toAddresses.length + input.ccAddresses.length}, ${input.userInTo}, ${input.userInCc},
      ${input.receivedAt}, ${input.sentAt}, ${input.isRead},
      ${input.isRead ? (input.receivedAt ?? new Date()) : null}, ${input.isDraft},
      ${input.hasAttachments}, ${input.importance}, ${input.flagStatus}, ${input.inferenceClass},
      ${input.categories}, ${input.webLink}, ${input.bodyText}, ${input.bodyHash},
      ${input.bodyTokens}, ${input.language}, ${db.json(input.headerFlags)},
      ${input.messageClass}, ${purgeAfter})
    on conflict (mailbox_id, internet_message_id) do update set
      graph_id            = excluded.graph_id,
      change_key          = excluded.change_key,
      folder_id           = coalesce(excluded.folder_id, message.folder_id),
      folder_path_at_ingest = coalesce(message.folder_path_at_ingest, excluded.folder_path_at_ingest),
      conversation_depth  = coalesce(excluded.conversation_depth, message.conversation_depth),
      is_read             = excluded.is_read,
      read_at             = case
                              when excluded.is_read and not message.is_read then now()
                              else message.read_at end,
      categories          = excluded.categories,
      flag_status         = excluded.flag_status,
      body_text           = coalesce(excluded.body_text, message.body_text),
      body_hash           = coalesce(excluded.body_hash, message.body_hash),
      body_tokens         = coalesce(excluded.body_tokens, message.body_tokens),
      language            = coalesce(excluded.language, message.language),
      header_flags        = case when excluded.header_flags = '{}'::jsonb
                                 then message.header_flags else excluded.header_flags end,
      message_class       = case when excluded.message_class = 'unknown'
                                 then message.message_class else excluded.message_class end,
      purge_bodies_after  = coalesce(excluded.purge_bodies_after, message.purge_bodies_after),
      is_deleted          = false,
      updated_at          = now()
    returning id`;

  if (!row) throw new Error('upsertMessage returned no row');
  const changed = existing === undefined || existing.change_key !== input.changeKey;
  return { id: row.id, changed };
}

export async function markDeleted(db: Db, mailboxId: string, graphId: string): Promise<void> {
  await db`
    update message set is_deleted = true, updated_at = now()
     where mailbox_id = ${mailboxId}::uuid and graph_id = ${graphId}`;
}

/** Thread affinity, prefilter rule R3. */
export async function threadFolders(
  db: Db,
  mailboxId: string,
  conversationId: string,
  excludeMessageId: string,
): Promise<{ folderId: string; lastSeen: Date | null }[]> {
  const rows = await db<{ folder_id: string; last_seen: Date | null }[]>`
    select m.folder_id, max(m.received_at) as last_seen
      from message m
      join mail_folder f on f.id = m.folder_id and f.is_routing_target
     where m.mailbox_id = ${mailboxId}::uuid
       and m.conversation_id = ${conversationId}
       and m.id <> ${excludeMessageId}::uuid
       and m.folder_id is not null
     group by m.folder_id
     order by last_seen desc`;
  return rows.map((r) => ({ folderId: r.folder_id, lastSeen: r.last_seen }));
}

/** Prior bodies from the same sender, for the signature detector. */
export async function senderPriorBodies(
  db: Db,
  mailboxId: string,
  fromAddress: string,
  limit = 5,
): Promise<string[]> {
  const rows = await db<{ body_text: string }[]>`
    select body_text from message
     where mailbox_id = ${mailboxId}::uuid and from_address = ${fromAddress}::citext
       and body_text is not null
     order by received_at desc limit ${limit}`;
  return rows.map((r) => r.body_text);
}
