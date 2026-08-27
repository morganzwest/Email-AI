/** Manifest section 6.3. Domain enums shared by both apps and the database. */
import { z } from 'zod';

export const RoleArchetype = z.enum(['individual_contributor', 'manager', 'director', 'executive']);
export const FilingMode = z.enum(['immediate', 'deferred', 'confirm']);
export const AutomationMode = z.enum(['shadow', 'assist', 'auto']);
export const MessageClass = z.enum(['unknown', 'human', 'bulk', 'automated', 'calendar', 'system']);
export const ActionType = z.enum(['respond', 'review', 'approve', 'schedule', 'delegate', 'fyi']);
export const Urgency = z.enum(['low', 'normal', 'high', 'critical']);
export const RecipientClass = z.enum(['internal', 'external_client', 'external_supplier', 'unknown']);

export const Direction = z.enum(['inbound', 'outbound']);
export const TerminatingStage = z.enum(['rule', 'vector', 'llm', 'escalation']);
export const RoutingOutcome = z.enum([
  'pending',
  'committed',
  'deferred',
  'review',
  'suppressed',
  'shadow',
  'failed',
  'undone',
]);
export const ActionStatus = z.enum(['open', 'in_progress', 'done', 'dismissed']);
export const DraftStatus = z.enum([
  'generated',
  'written_to_outlook',
  'edited',
  'accepted',
  'discarded',
  'failed',
]);
export const ReplyMode = z.enum(['reply', 'reply_all']);
export const FeedbackKind = z.enum([
  'folder_correction',
  'category_correction',
  'action_dismissed',
  'action_completed',
  'draft_edited',
  'draft_discarded',
  'draft_accepted',
  'folder_purpose_edited',
  'style_overridden',
]);
export const ConnectionStatus = z.enum(['connected', 'disconnected', 'suspended']);
export const BackfillState = z.enum([
  'pending',
  'folders',
  'messages',
  'profiling',
  'style',
  'complete',
  'failed',
]);
export const PurposeSource = z.enum(['none', 'model', 'user']);
export const DraftFlag = z.enum(['commitment_requested', 'complaint', 'negotiation', 'out_of_scope']);
export const SubjectType = z.enum(['person', 'project', 'client', 'policy', 'other']);
export const IngestSource = z.enum(['webhook', 'delta', 'backfill']);

export type RoleArchetype = z.infer<typeof RoleArchetype>;
export type FilingMode = z.infer<typeof FilingMode>;
export type AutomationMode = z.infer<typeof AutomationMode>;
export type MessageClass = z.infer<typeof MessageClass>;
export type ActionType = z.infer<typeof ActionType>;
export type Urgency = z.infer<typeof Urgency>;
export type RecipientClass = z.infer<typeof RecipientClass>;
export type Direction = z.infer<typeof Direction>;
export type TerminatingStage = z.infer<typeof TerminatingStage>;
export type RoutingOutcome = z.infer<typeof RoutingOutcome>;
export type ActionStatus = z.infer<typeof ActionStatus>;
export type DraftStatus = z.infer<typeof DraftStatus>;
export type ReplyMode = z.infer<typeof ReplyMode>;
export type FeedbackKind = z.infer<typeof FeedbackKind>;
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;
export type BackfillState = z.infer<typeof BackfillState>;
export type PurposeSource = z.infer<typeof PurposeSource>;
export type DraftFlag = z.infer<typeof DraftFlag>;
export type SubjectType = z.infer<typeof SubjectType>;
export type IngestSource = z.infer<typeof IngestSource>;

/** The folder path the router returns when no candidate fits (manifest 9.1). */
export const UNRESOLVED_FOLDER_PATH = 'UNRESOLVED';
/** The category applied to every draft the system writes to Outlook (manifest 11.1). */
export const AI_DRAFT_CATEGORY = 'AI Draft';
/**
 * Folders that are never routing targets regardless of what the profiler says
 * (architecture spec 6.2). The last two are not user-visible mail folders.
 */
export const NEVER_ROUTING_TARGET_WELL_KNOWN = [
  'deleteditems',
  'junkemail',
  'drafts',
  'sentitems',
  'outbox',
  'conversationhistory',
  'recoverableitemsdeletions',
] as const;
