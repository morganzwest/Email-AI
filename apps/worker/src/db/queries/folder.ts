/** Typed folder queries, including the sender-statistics maintenance. */
import { NEVER_ROUTING_TARGET_WELL_KNOWN, type FilingMode } from '@mailtriage/contracts';
import type { Db } from '../index.ts';

export interface FolderRow {
  id: string;
  mailbox_id: string;
  graph_id: string;
  parent_graph_id: string | null;
  display_name: string;
  path: string;
  depth: number;
  well_known_name: string | null;
  total_item_count: number | null;
  is_routing_target: boolean;
  is_frozen: boolean;
  filing_mode_override: FilingMode | null;
  purpose: string | null;
  profile_version: number;
}

export async function listFolders(db: Db, mailboxId: string): Promise<FolderRow[]> {
  return db<FolderRow[]>`
    select id, mailbox_id, graph_id, parent_graph_id, display_name, path, depth,
           well_known_name, total_item_count, is_routing_target, is_frozen,
           filing_mode_override, purpose, profile_version
      from mail_folder where mailbox_id = ${mailboxId}::uuid order by path`;
}

export async function getFolderByGraphId(
  db: Db,
  mailboxId: string,
  graphId: string,
): Promise<FolderRow | null> {
  const [row] = await db<FolderRow[]>`
    select id, mailbox_id, graph_id, parent_graph_id, display_name, path, depth,
           well_known_name, total_item_count, is_routing_target, is_frozen,
           filing_mode_override, purpose, profile_version
      from mail_folder where mailbox_id = ${mailboxId}::uuid and graph_id = ${graphId}`;
  return row ?? null;
}

export async function getFolderByPath(
  db: Db,
  mailboxId: string,
  path: string,
): Promise<FolderRow | null> {
  const [row] = await db<FolderRow[]>`
    select id, mailbox_id, graph_id, parent_graph_id, display_name, path, depth,
           well_known_name, total_item_count, is_routing_target, is_frozen,
           filing_mode_override, purpose, profile_version
      from mail_folder where mailbox_id = ${mailboxId}::uuid and path = ${path}`;
  return row ?? null;
}

export interface UpsertFolderInput {
  readonly mailboxId: string;
  readonly graphId: string;
  readonly parentGraphId: string | null;
  readonly displayName: string;
  readonly path: string;
  readonly depth: number;
  readonly wellKnownName: string | null;
  readonly totalItemCount: number | null;
}

/**
 * Never route into a folder the system does not understand: well-known system
 * folders are excluded at creation and stay excluded (architecture spec 6.2).
 */
export async function upsertFolder(db: Db, input: UpsertFolderInput): Promise<string> {
  const isSystem = NEVER_ROUTING_TARGET_WELL_KNOWN.includes(
    (input.wellKnownName ?? '').toLowerCase() as (typeof NEVER_ROUTING_TARGET_WELL_KNOWN)[number],
  );
  const [row] = await db<{ id: string }[]>`
    insert into mail_folder
      (mailbox_id, graph_id, parent_graph_id, display_name, path, depth,
       well_known_name, total_item_count, is_routing_target)
    values (${input.mailboxId}::uuid, ${input.graphId}, ${input.parentGraphId},
            ${input.displayName}, ${input.path}, ${input.depth},
            ${input.wellKnownName}, ${input.totalItemCount}, ${!isSystem})
    on conflict (mailbox_id, graph_id) do update
      set parent_graph_id = excluded.parent_graph_id,
          display_name    = excluded.display_name,
          path            = excluded.path,
          depth           = excluded.depth,
          well_known_name = excluded.well_known_name,
          total_item_count = excluded.total_item_count
    returning id`;
  if (!row) throw new Error('upsertFolder returned no row');
  return row.id;
}

export interface SenderPurityRow {
  folder_id: string;
  n: number;
  purity: string;
}

export async function senderPurity(
  db: Db,
  mailboxId: string,
  scope: 'address' | 'domain',
  key: string,
): Promise<{ folderId: string; n: number; purity: number } | null> {
  const [row] = await db<SenderPurityRow[]>`
    select folder_id, n, purity from sender_purity(${mailboxId}::uuid, ${scope}, ${key}::citext)
     limit 1`;
  if (!row) return null;
  return { folderId: row.folder_id, n: row.n, purity: Number(row.purity) };
}

/** Incremental maintenance on ingest; the weekly profile rebuild recomputes fully. */
export async function bumpSenderStat(
  db: Db,
  input: { mailboxId: string; folderId: string; address: string | null; domain: string | null },
): Promise<void> {
  for (const [scope, key] of [
    ['address', input.address],
    ['domain', input.domain],
  ] as const) {
    if (!key) continue;
    await db`
      insert into folder_sender_stat (mailbox_id, folder_id, scope, key, n, last_seen_at)
      values (${input.mailboxId}::uuid, ${input.folderId}::uuid, ${scope}, ${key}::citext, 1, now())
      on conflict (mailbox_id, folder_id, scope, key)
        do update set n = folder_sender_stat.n + 1, last_seen_at = now()`;
  }
}

/** Reverses a sender statistic when a user move contradicts where we filed it. */
export async function decrementSenderStat(
  db: Db,
  input: { mailboxId: string; folderId: string; address: string | null; domain: string | null },
): Promise<void> {
  for (const [scope, key] of [
    ['address', input.address],
    ['domain', input.domain],
  ] as const) {
    if (!key) continue;
    await db`
      update folder_sender_stat set n = greatest(0, n - 1)
       where mailbox_id = ${input.mailboxId}::uuid and folder_id = ${input.folderId}::uuid
         and scope = ${scope} and key = ${key}::citext`;
  }
}
