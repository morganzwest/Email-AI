/**
 * Stage 4, manifest section 8.7. The only module that moves or categorises a
 * message in Graph.
 *
 * Every mutation re-checks its preconditions immediately before the call and
 * writes an audit_log row in the same transaction as the local state change.
 */
import { z } from 'zod';
import {
  AI_DRAFT_CATEGORY,
  AppError,
  CONF_AUTO_COMMIT,
  CONF_CATEGORY_COMMIT,
  CONF_REVIEW_FLOOR,
  MAX_CATEGORIES_PER_MESSAGE,
  MAX_MOVES_PER_MAILBOX_PER_HOUR,
  type FilingMode,
  type RoutingOutcome,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import type { GraphClient } from '../graph/client.ts';
import { OutlookCategorySchema } from '../graph/types.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('pipeline/commit');

const HOUR_SECONDS = 3600;

/** Outlook's preset category colours, assigned in order as new names appear. */
const PRESET_COLORS = [
  'preset0',
  'preset1',
  'preset2',
  'preset3',
  'preset4',
  'preset5',
  'preset6',
  'preset7',
  'preset8',
  'preset9',
  'preset10',
  'preset11',
  'preset12',
  'preset13',
  'preset14',
  'preset15',
  'preset16',
  'preset17',
  'preset18',
  'preset19',
  'preset20',
  'preset21',
  'preset22',
  'preset23',
  'preset24',
] as const;

export interface CommitInput {
  readonly mailboxId: string;
  readonly messageId: string;
  readonly decisionId: string;
  readonly correlationId: string;
}

export interface CommitResult {
  readonly outcome: RoutingOutcome;
  readonly categoriesApplied: string[];
  readonly moved: boolean;
  readonly reason: string | null;
}

interface CommitRow {
  automation_mode: 'shadow' | 'assist' | 'auto';
  mailbox_filing_mode: FilingMode;
  folder_filing_mode: FilingMode | null;
  folder_graph_id: string | null;
  folder_is_frozen: boolean | null;
  proposed_folder_id: string | null;
  folder_confidence: string | null;
  category_confidence: string | null;
  proposed_categories: string[];
  graph_id: string;
  current_folder_id: string | null;
  existing_categories: string[];
  bodies_purged_at: Date | null;
  is_deleted: boolean;
}

async function loadCommitRow(input: CommitInput): Promise<CommitRow | null> {
  const [row] = await sql<CommitRow[]>`
    select mb.automation_mode,
           mb.filing_mode              as mailbox_filing_mode,
           f.filing_mode_override      as folder_filing_mode,
           f.graph_id                  as folder_graph_id,
           f.is_frozen                 as folder_is_frozen,
           d.proposed_folder_id,
           d.folder_confidence,
           d.category_confidence,
           d.proposed_categories,
           m.graph_id,
           m.folder_id                 as current_folder_id,
           m.categories                as existing_categories,
           m.bodies_purged_at,
           m.is_deleted
      from routing_decision d
      join mailbox mb on mb.id = d.mailbox_id
      join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
      left join mail_folder f on f.id = d.proposed_folder_id
     where d.id = ${input.decisionId}::uuid and d.mailbox_id = ${input.mailboxId}::uuid`;
  return row ?? null;
}

async function finish(
  input: CommitInput,
  outcome: RoutingOutcome,
  reason: string | null,
  categoriesApplied: string[] = [],
  moved = false,
): Promise<CommitResult> {
  await sql`
    update routing_decision
       set outcome = ${outcome},
           committed_at = ${outcome === 'committed' ? new Date() : null}
     where id = ${input.decisionId}::uuid`;
  return { outcome, categoriesApplied, moved, reason };
}

/**
 * Ensures every proposed category exists in masterCategories before it is
 * applied. A name that does not exist applies without colour and looks broken
 * in Outlook (architecture spec 7, stage 4).
 */
export async function ensureCategoriesExist(
  graph: GraphClient,
  mailboxId: string,
  names: readonly string[],
): Promise<string[]> {
  if (names.length === 0) return [];
  const capped = names.slice(0, MAX_CATEGORIES_PER_MESSAGE);

  const existing = await sql<{ display_name: string; color: string | null }[]>`
    select display_name, color from outlook_category where mailbox_id = ${mailboxId}::uuid`;
  const known = new Set(existing.map((e) => e.display_name));
  const usedColors = new Set(existing.map((e) => e.color).filter((c): c is string => c !== null));

  for (const name of capped) {
    if (known.has(name)) continue;
    const color = PRESET_COLORS.find((c) => !usedColors.has(c)) ?? PRESET_COLORS[0];
    const created = await graph.post(
      '/me/outlook/masterCategories',
      { displayName: name, color },
      OutlookCategorySchema,
    );
    usedColors.add(color);
    await sql`
      insert into outlook_category (mailbox_id, graph_id, display_name, color)
      values (${mailboxId}::uuid, ${created.id}, ${created.displayName}, ${created.color ?? color})
      on conflict (mailbox_id, display_name) do update set graph_id = excluded.graph_id`;
  }
  return capped;
}

const MovedMessageSchema = z.object({ id: z.string() });

async function performMove(
  graph: GraphClient,
  input: CommitInput,
  row: CommitRow,
): Promise<{ moved: boolean; reason: string | null }> {
  if (row.is_deleted || row.bodies_purged_at !== null) {
    return { moved: false, reason: 'message no longer present locally' };
  }
  if (!row.folder_graph_id || !row.proposed_folder_id) {
    return { moved: false, reason: 'proposed folder is gone' };
  }
  if (row.folder_is_frozen) {
    return { moved: false, reason: 'folder is frozen' };
  }

  // The user may have refiled it already. That is a correction, not a race to win.
  const [current] = await sql<{ folder_id: string | null; ingest_folder: string | null }[]>`
    select m.folder_id, m.folder_path_at_ingest as ingest_folder
      from message m
     where m.mailbox_id = ${input.mailboxId}::uuid and m.id = ${input.messageId}::uuid`;
  if (current && current.folder_id !== null && current.folder_id === row.proposed_folder_id) {
    return { moved: false, reason: 'message already lives in the proposed folder' };
  }

  const [usage] = await sql<{ bump_usage_window: string }[]>`
    select bump_usage_window(${input.mailboxId}::uuid, 'moves', 1, ${HOUR_SECONDS})`;
  if (Number(usage?.bump_usage_window ?? 0) > MAX_MOVES_PER_MAILBOX_PER_HOUR) {
    await sql`select bump_usage_window(${input.mailboxId}::uuid, 'moves', -1, ${HOUR_SECONDS})`;
    throw new AppError(
      'CONFLICT',
      'Hourly move cap reached for this mailbox',
      { mailbox_id: input.mailboxId },
      true,
    );
  }

  const moved = await graph.post(
    `/me/messages/${row.graph_id}/move`,
    { destinationId: row.folder_graph_id },
    MovedMessageSchema,
  );

  // With immutable ids the id is unchanged. A mismatch means the Prefer header
  // was lost somewhere, which would silently break every foreign key we hold.
  if (moved.id !== row.graph_id) {
    log.error(
      { mailbox_id: input.mailboxId, correlation_id: input.correlationId },
      'message id changed across a move: immutable ids are not in effect',
    );
  }

  await sql.begin(async (tx) => {
    await tx`
      update message set folder_id = ${row.proposed_folder_id}
       where mailbox_id = ${input.mailboxId}::uuid and id = ${input.messageId}::uuid`;
    await tx`
      insert into audit_log (mailbox_id, actor, action, entity_type, entity_id, before, after, reversible)
      values (${input.mailboxId}::uuid, 'system', 'move_message', 'message', ${input.messageId},
              ${tx.json({ folder_id: row.current_folder_id })},
              ${tx.json({ folder_id: row.proposed_folder_id })}, true)`;
  });

  return { moved: true, reason: null };
}

/**
 * Manifest 8.7. Categories commit immediately and non-destructively; moves
 * commit on the deferred trigger unless the effective filing mode says
 * otherwise.
 */
export async function commitMessage(
  graph: GraphClient,
  input: CommitInput,
): Promise<CommitResult> {
  const row = await loadCommitRow(input);
  if (!row) {
    throw new AppError('NOT_FOUND', 'Decision or message vanished before commit', {
      mailbox_id: input.mailboxId,
      decision_id: input.decisionId,
    });
  }

  if (row.automation_mode === 'shadow') {
    return finish(input, 'shadow', 'mailbox is in shadow mode');
  }

  const folderConfidence = Number(row.folder_confidence ?? 0);
  const categoryConfidence = Number(row.category_confidence ?? 0);
  const effectiveMode: FilingMode = row.folder_filing_mode ?? row.mailbox_filing_mode;

  let categoriesApplied: string[] = [];
  if (categoryConfidence >= CONF_CATEGORY_COMMIT && row.proposed_categories.length > 0) {
    const names = await ensureCategoriesExist(graph, input.mailboxId, row.proposed_categories);
    const union = [...new Set([...row.existing_categories, ...names])].filter(
      (c) => c !== AI_DRAFT_CATEGORY,
    );
    await graph.patch(`/me/messages/${row.graph_id}`, { categories: union }, z.object({ id: z.string() }));
    await sql.begin(async (tx) => {
      await tx`
        update message set categories = ${union}
         where mailbox_id = ${input.mailboxId}::uuid and id = ${input.messageId}::uuid`;
      await tx`
        insert into audit_log (mailbox_id, actor, action, entity_type, entity_id, before, after, reversible)
        values (${input.mailboxId}::uuid, 'system', 'apply_categories', 'message', ${input.messageId},
                ${tx.json({ categories: row.existing_categories })},
                ${tx.json({ categories: union })}, true)`;
    });
    categoriesApplied = names;
  }

  if (folderConfidence < CONF_REVIEW_FLOOR) {
    return finish(input, 'review', 'below the review floor', categoriesApplied);
  }
  if (folderConfidence < CONF_AUTO_COMMIT || effectiveMode === 'confirm') {
    return finish(input, 'review', 'awaiting user confirmation', categoriesApplied);
  }
  if (row.automation_mode !== 'auto') {
    return finish(input, 'review', 'mailbox is in assist mode', categoriesApplied);
  }

  if (effectiveMode === 'immediate') {
    const { moved, reason } = await performMove(graph, input, row);
    if (!moved) {
      await recordAbortedMove(input, reason);
      return finish(input, 'review', reason, categoriesApplied);
    }
    return finish(input, 'committed', null, categoriesApplied, true);
  }

  // Deferred: swept by sweep-deferred-moves once the trigger conditions hold.
  return finish(input, 'deferred', 'queued for the deferred move trigger', categoriesApplied);
}

/** A move the user pre-empted is training data, not an error. */
async function recordAbortedMove(input: CommitInput, reason: string | null): Promise<void> {
  await sql`
    insert into feedback_event (mailbox_id, message_id, kind, system_value, user_value)
    values (${input.mailboxId}::uuid, ${input.messageId}::uuid, 'folder_correction',
            ${sql.json({ decision_id: input.decisionId, aborted: reason })},
            ${sql.json({ source: 'pre_empted_by_user' })})`;
}

/** Used by the deferred sweep, which has already proven the trigger conditions. */
export async function commitDeferredMove(
  graph: GraphClient,
  input: CommitInput,
): Promise<CommitResult> {
  const row = await loadCommitRow(input);
  if (!row) {
    throw new AppError('NOT_FOUND', 'Decision or message vanished before deferred commit', {
      mailbox_id: input.mailboxId,
      decision_id: input.decisionId,
    });
  }
  const { moved, reason } = await performMove(graph, input, row);
  if (!moved) {
    await recordAbortedMove(input, reason);
    return finish(input, 'review', reason);
  }
  return finish(input, 'committed', null, [], true);
}
