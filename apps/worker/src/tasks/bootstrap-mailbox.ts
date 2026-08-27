/**
 * Manifest task 1.7, architecture spec 5.1. The bootstrap sequence run once on
 * connection: profile and settings, the folder tree, the category palette, then
 * one backfill job per folder.
 *
 * Idempotent: rerunning it re-enumerates and upserts, and the backfill jobs
 * collapse on their job keys.
 */
import { type z } from 'zod';
import {
  INGEST_WINDOW_DAYS,
  SHADOW_PERIOD_DAYS,
  jobKey,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { setBackfillState } from '../db/queries/mailbox.ts';
import { upsertFolder } from '../db/queries/folder.ts';
import { createGraphClient, type GraphClient } from '../graph/client.ts';
import {
  MailFolderSchema,
  MailboxSettingsSchema,
  OutlookCategorySchema,
  UserSchema,
  collectionOf,
} from '../graph/types.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';
import { ensureSubscription } from './renew-subscriptions.ts';

const FOLDER_PAGE_SIZE = 100;

interface FolderNode {
  readonly graphId: string;
  readonly parentGraphId: string | null;
  readonly displayName: string;
  readonly wellKnownName: string | null;
  readonly totalItemCount: number | null;
}

async function enumerateFolders(graph: GraphClient): Promise<FolderNode[]> {
  const out: FolderNode[] = [];
  const seen = new Set<string>();

  async function walk(path: string): Promise<void> {
    for await (const page of graph.paginate(path, MailFolderSchema)) {
      for (const f of page) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push({
          graphId: f.id,
          parentGraphId: f.parentFolderId ?? null,
          displayName: f.displayName,
          wellKnownName: f.wellKnownName ?? null,
          totalItemCount: f.totalItemCount ?? null,
        });
        if ((f.childFolderCount ?? 0) > 0) {
          await walk(`/me/mailFolders/${f.id}/childFolders?$top=${FOLDER_PAGE_SIZE}`);
        }
      }
    }
  }

  await walk(`/me/mailFolders?$top=${FOLDER_PAGE_SIZE}&$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,wellKnownName`);
  return out;
}

/** Materialised path, "/Inbox/Clients/Acme", built from the parent chain. */
function buildPaths(nodes: readonly FolderNode[]): Map<string, { path: string; depth: number }> {
  const byId = new Map(nodes.map((n) => [n.graphId, n]));
  const resolved = new Map<string, { path: string; depth: number }>();

  const resolve = (node: FolderNode, guard: Set<string>): { path: string; depth: number } => {
    const cached = resolved.get(node.graphId);
    if (cached) return cached;
    if (guard.has(node.graphId)) {
      // A cycle should be impossible; treat it as a top-level folder rather
      // than recursing forever.
      const fallback = { path: `/${node.displayName}`, depth: 0 };
      resolved.set(node.graphId, fallback);
      return fallback;
    }
    guard.add(node.graphId);

    const parent = node.parentGraphId ? byId.get(node.parentGraphId) : undefined;
    const result = parent
      ? (() => {
          const p = resolve(parent, guard);
          return { path: `${p.path}/${node.displayName}`, depth: p.depth + 1 };
        })()
      : { path: `/${node.displayName}`, depth: 0 };
    resolved.set(node.graphId, result);
    return result;
  };

  for (const node of nodes) resolve(node, new Set());
  return resolved;
}

async function run(
  payload: TaskPayload<'bootstrap-mailbox'>,
  ctx: TaskContext,
): Promise<void> {
  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);

  // 1. Profile and mailbox settings.
  const [user, settings] = await Promise.all([
    graph.get('/me', UserSchema),
    graph
      .get('/me/mailboxSettings', MailboxSettingsSchema)
      .catch(() => ({}) as z.infer<typeof MailboxSettingsSchema>),
  ]);

  await sql`
    update mailbox
       set ms_user_id = ${user.id},
           upn = ${user.userPrincipalName}::citext,
           display_name = ${user.displayName ?? null},
           timezone = ${settings.timeZone ?? 'Europe/London'},
           locale = ${settings.language?.locale ?? 'en-GB'},
           shadow_until = coalesce(shadow_until, now() + make_interval(days => ${SHADOW_PERIOD_DAYS}))
     where id = ${payload.mailbox_id}::uuid`;

  // 2. Folder tree.
  await setBackfillState(sql, payload.mailbox_id, 'folders');
  const nodes = await enumerateFolders(graph);
  const paths = buildPaths(nodes);
  for (const node of nodes) {
    const resolved = paths.get(node.graphId);
    await upsertFolder(sql, {
      mailboxId: payload.mailbox_id,
      graphId: node.graphId,
      parentGraphId: node.parentGraphId,
      displayName: node.displayName,
      path: resolved?.path ?? `/${node.displayName}`,
      depth: resolved?.depth ?? 0,
      wellKnownName: node.wellKnownName,
      totalItemCount: node.totalItemCount,
    });
  }
  ctx.log.info({ folders: nodes.length }, 'folder tree enumerated');

  // 3. Category palette.
  const categories = await graph.get(
    '/me/outlook/masterCategories',
    collectionOf(OutlookCategorySchema),
  );
  for (const c of categories.value) {
    await sql`
      insert into outlook_category (mailbox_id, graph_id, display_name, color)
      values (${payload.mailbox_id}::uuid, ${c.id}, ${c.displayName}, ${c.color ?? null})
      on conflict (mailbox_id, display_name)
        do update set graph_id = excluded.graph_id, color = excluded.color`;
  }

  // 4. One backfill job per folder, plus the live subscription.
  await setBackfillState(sql, payload.mailbox_id, 'messages');
  await sql.begin(async (tx) => {
    for (const node of nodes) {
      await enqueue(ctx.helpers, 
        'backfill-page',
        {
          mailbox_id: payload.mailbox_id,
          correlation_id: payload.correlation_id,
          folder_graph_id: node.graphId,
          next_link: null,
        },
        {
          jobKey: jobKey.backfillPage(payload.mailbox_id, node.graphId, 'first'),
          jobKeyMode: 'preserve_run_at',
        },
      );
    }
    void tx;
  });

  await ensureSubscription(graph, payload.mailbox_id, ctx.log);

  ctx.log.info(
    { folders: nodes.length, categories: categories.value.length, window_days: INGEST_WINDOW_DAYS },
    'bootstrap complete, backfill enqueued',
  );
}

export default defineTask('bootstrap-mailbox', run);
