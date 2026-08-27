/** routing_decision and action_item writes. */
import type {
  ActionType,
  RoutingOutcome,
  TerminatingStage,
  Urgency,
} from '@mailtriage/contracts';
import type { Db } from '../index.ts';

export interface RecordDecisionInput {
  readonly mailboxId: string;
  readonly messageId: string;
  readonly correlationId: string;
  readonly terminatingStage: TerminatingStage;
  readonly ruleFired: string | null;
  readonly model: string | null;
  readonly promptVersion: string | null;
  readonly proposedFolderId: string | null;
  readonly folderConfidence: number;
  readonly proposedCategories: string[];
  readonly categoryConfidence: number;
  readonly vectorTopFolderId: string | null;
  readonly vectorTopScore: number | null;
  readonly vectorMargin: number | null;
  readonly agreement: boolean | null;
  readonly requiresAction: boolean;
  readonly actionType: ActionType | null;
  readonly actionSummary: string | null;
  readonly responseRequired: boolean;
  readonly urgency: Urgency | null;
  readonly deadlineOn: string | null;
  readonly reasoning: string | null;
  readonly inputTokens: number | null;
  readonly cachedTokens: number | null;
  readonly outputTokens: number | null;
  readonly latencyMs: number | null;
  readonly outcome: RoutingOutcome;
}

export async function recordDecision(db: Db, input: RecordDecisionInput): Promise<string> {
  const [row] = await db<{ id: string }[]>`
    insert into routing_decision (
      mailbox_id, message_id, correlation_id, terminating_stage, rule_fired, model,
      prompt_version, proposed_folder_id, folder_confidence, proposed_categories,
      category_confidence, vector_top_folder_id, vector_top_score, vector_margin,
      agreement, requires_action, action_type, action_summary, response_required,
      urgency, deadline_on, reasoning, input_tokens, cached_tokens, output_tokens,
      latency_ms, outcome)
    values (
      ${input.mailboxId}::uuid, ${input.messageId}::uuid, ${input.correlationId},
      ${input.terminatingStage}, ${input.ruleFired}, ${input.model}, ${input.promptVersion},
      ${input.proposedFolderId}, ${input.folderConfidence}, ${input.proposedCategories},
      ${input.categoryConfidence}, ${input.vectorTopFolderId}, ${input.vectorTopScore},
      ${input.vectorMargin}, ${input.agreement}, ${input.requiresAction}, ${input.actionType},
      ${input.actionSummary}, ${input.responseRequired}, ${input.urgency}, ${input.deadlineOn},
      ${input.reasoning}, ${input.inputTokens}, ${input.cachedTokens}, ${input.outputTokens},
      ${input.latencyMs}, ${input.outcome})
    returning id`;
  if (!row) throw new Error('recordDecision returned no row');
  return row.id;
}

export interface UpsertActionInput {
  readonly mailboxId: string;
  readonly messageId: string;
  readonly conversationId: string | null;
  readonly type: ActionType;
  readonly summary: string;
  readonly dueOn: string | null;
  readonly urgency: Urgency;
}

/**
 * An action item pins the message in the Inbox until closed, which is the
 * mechanism enforcing the "except emails requiring action" exclusion.
 */
export async function upsertActionItem(db: Db, input: UpsertActionInput): Promise<void> {
  await db`
    insert into action_item (mailbox_id, message_id, conversation_id, type, summary, due_on, urgency)
    values (${input.mailboxId}::uuid, ${input.messageId}::uuid, ${input.conversationId},
            ${input.type}, ${input.summary}, ${input.dueOn}, ${input.urgency})
    on conflict (mailbox_id, message_id) do update set
      type = excluded.type,
      summary = excluded.summary,
      due_on = excluded.due_on,
      urgency = excluded.urgency,
      updated_at = now()
     where action_item.status in ('open','in_progress')`;
}

export async function priorDecisionForDuplicate(
  db: Db,
  input: { mailboxId: string; bodyHash: string; fromAddress: string; windowDays: number },
): Promise<{
  folderId: string | null;
  categories: string[];
  folderConfidence: number;
  categoryConfidence: number;
  ageDays: number;
} | null> {
  const [row] = await db<
    {
      proposed_folder_id: string | null;
      proposed_categories: string[];
      folder_confidence: string | null;
      category_confidence: string | null;
      age_days: string;
    }[]
  >`
    select d.proposed_folder_id, d.proposed_categories, d.folder_confidence,
           d.category_confidence,
           extract(epoch from (now() - d.created_at)) / 86400 as age_days
      from routing_decision d
      join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
     where d.mailbox_id = ${input.mailboxId}::uuid
       and m.body_hash = ${input.bodyHash}
       and m.from_address = ${input.fromAddress}::citext
       and d.outcome not in ('failed','pending')
       and d.created_at > now() - make_interval(days => ${input.windowDays})
     order by d.created_at desc limit 1`;
  if (!row) return null;
  return {
    folderId: row.proposed_folder_id,
    categories: row.proposed_categories,
    folderConfidence: Number(row.folder_confidence ?? 0),
    categoryConfidence: Number(row.category_confidence ?? 0),
    ageDays: Number(row.age_days),
  };
}
