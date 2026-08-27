/** Manifest section 6.1 and 6.2. Queue payloads and the retry policy table. */
import { z } from 'zod';
import { IngestSource } from './domain.ts';

const Base = z.object({
  mailbox_id: z.string().uuid(),
  correlation_id: z.string().min(8),
});

export const TaskPayloads = {
  'bootstrap-mailbox': Base,
  // Creates the mailbox row for a signed-in user and enqueues the bootstrap.
  // Keyed on the user rather than a mailbox: only the worker may insert into
  // mailbox (manifest 5.9), so at enqueue time no mailbox id exists yet.
  'link-mailbox': z.object({
    user_id: z.string().min(1),
    correlation_id: z.string().min(8),
  }),
  // Manifest task 5.4. Disconnect-and-erase must revoke the Graph subscription
  // and the refresh token before the row is deleted, and only the worker can
  // reach either, so the web app asks rather than doing it itself.
  'disconnect-mailbox': Base,
  // Manifest task 5.3. Undo reverses a Graph mutation, so it belongs to the
  // worker; the web app records the intent and enqueues.
  'undo-action': Base.extend({ audit_log_id: z.number().int() }),
  'backfill-page': Base.extend({
    folder_graph_id: z.string(),
    next_link: z.string().url().nullable(),
  }),
  'ingest-message': Base.extend({ graph_id: z.string(), source: IngestSource }),
  'classify-message': Base.extend({ message_id: z.string().uuid() }),
  'commit-message': Base.extend({
    message_id: z.string().uuid(),
    decision_id: z.string().uuid(),
  }),
  'generate-draft': Base.extend({
    message_id: z.string().uuid(),
    // A one-line steer from the draft-review screen (manifest 13, screen 2).
    // Transient: it shapes this one generation and is never stored.
    instruction: z.string().max(300).optional(),
  }),
  'profile-folder': Base.extend({ folder_id: z.string().uuid() }),
  'profile-folders': Base.partial({ mailbox_id: true }),
  'rebuild-style': Base.partial({ mailbox_id: true }),
  'reconcile-delta': Base.partial({ mailbox_id: true }),
  'renew-subscriptions': Base.partial({ mailbox_id: true }),
  'purge-bodies': z.object({ correlation_id: z.string() }),
  'sweep-deferred-moves': z.object({ correlation_id: z.string() }),
  'consistency-check': z.object({ correlation_id: z.string() }),
} as const;

export type TaskName = keyof typeof TaskPayloads;
export type TaskPayload<T extends TaskName> = z.infer<(typeof TaskPayloads)[T]>;

export const TASK_NAMES = Object.keys(TaskPayloads) as TaskName[];

export interface RetryPolicy {
  /** graphile-worker maxAttempts. */
  readonly maxAttempts: number;
  /** First retry delay in seconds; subsequent attempts double it. */
  readonly baseDelaySeconds: number;
  /** Fixed delay in seconds when the task does not use exponential backoff. */
  readonly fixedDelaySeconds?: number;
}

/** Manifest section 6.2. GRAPH_THROTTLED overrides these with Retry-After. */
export const RETRY_POLICY: Record<TaskName, RetryPolicy> = {
  'bootstrap-mailbox': { maxAttempts: 3, baseDelaySeconds: 30 },
  'link-mailbox': { maxAttempts: 3, baseDelaySeconds: 15 },
  'disconnect-mailbox': { maxAttempts: 3, baseDelaySeconds: 30 },
  'undo-action': { maxAttempts: 3, baseDelaySeconds: 15 },
  'backfill-page': { maxAttempts: 5, baseDelaySeconds: 10 },
  'ingest-message': { maxAttempts: 5, baseDelaySeconds: 5 },
  'classify-message': { maxAttempts: 3, baseDelaySeconds: 30 },
  'commit-message': { maxAttempts: 5, baseDelaySeconds: 30 },
  'generate-draft': { maxAttempts: 2, baseDelaySeconds: 300, fixedDelaySeconds: 300 },
  'profile-folder': { maxAttempts: 2, baseDelaySeconds: 600, fixedDelaySeconds: 600 },
  'profile-folders': { maxAttempts: 2, baseDelaySeconds: 600, fixedDelaySeconds: 600 },
  'rebuild-style': { maxAttempts: 2, baseDelaySeconds: 3600, fixedDelaySeconds: 3600 },
  'reconcile-delta': { maxAttempts: 3, baseDelaySeconds: 60 },
  'renew-subscriptions': { maxAttempts: 3, baseDelaySeconds: 60 },
  'purge-bodies': { maxAttempts: 2, baseDelaySeconds: 600 },
  'sweep-deferred-moves': { maxAttempts: 2, baseDelaySeconds: 120 },
  'consistency-check': { maxAttempts: 1, baseDelaySeconds: 600 },
};

/**
 * Job keys, manifest section 6.2. Duplicate enqueues collapse onto one job.
 * Tasks not listed here are fanned out by cron and keyed on the mailbox alone.
 */
export const jobKey = {
  ingestMessage: (mailboxId: string, graphId: string) => `ingest:${mailboxId}:${graphId}`,
  classifyMessage: (messageId: string) => `classify:${messageId}`,
  commitMessage: (messageId: string) => `commit:${messageId}`,
  generateDraft: (messageId: string) => `draft:${messageId}`,
  profileFolder: (folderId: string) => `profile:${folderId}`,
  rebuildStyle: (mailboxId: string) => `style:${mailboxId}`,
  bootstrapMailbox: (mailboxId: string) => `bootstrap:${mailboxId}`,
  linkMailbox: (userId: string) => `link:${userId}`,
  disconnectMailbox: (mailboxId: string) => `disconnect:${mailboxId}`,
  undoAction: (auditLogId: number) => `undo:${auditLogId}`,
  backfillPage: (mailboxId: string, folderGraphId: string, cursorHash: string) =>
    `backfill:${mailboxId}:${folderGraphId}:${cursorHash}`,
  reconcileDelta: (mailboxId: string) => `reconcile:${mailboxId}`,
  renewSubscriptions: (mailboxId: string) => `renew:${mailboxId}`,
} as const;

/** The exact string a task file must be registered under (manifest 3.1). */
export function assertTaskName(name: string): TaskName {
  if (!(name in TaskPayloads)) throw new Error(`Unknown task name: ${name}`);
  return name as TaskName;
}
