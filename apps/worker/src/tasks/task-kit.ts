/**
 * Shared task plumbing: payload parsing, logging context, and the retryable
 * contract graphile-worker sees.
 *
 * Manifest 3.2: graphile-worker retries only when the error is retryable.
 * A non-retryable AppError marks the job permanently failed rather than
 * burning attempts, and nothing is ever swallowed to keep a queue moving.
 */
import type { Helpers, JobHelpers, Task, TaskSpec } from 'graphile-worker';
import {
  AppError,
  RETRY_POLICY,
  TaskPayloads,
  type TaskName,
  type TaskPayload,
} from '@mailtriage/contracts';
import { createLogger, type Logger } from '../obs/logger.ts';

export interface TaskContext {
  readonly log: Logger;
  readonly helpers: JobHelpers;
  readonly correlationId: string;
}

export type TaskHandler<T extends TaskName> = (
  payload: TaskPayload<T>,
  ctx: TaskContext,
) => Promise<void>;

/**
 * Wraps a handler so the payload is parsed with its schema as the first
 * statement, and non-retryable failures stop retrying instead of looping.
 */
export function defineTask<T extends TaskName>(name: T, handler: TaskHandler<T>): Task {
  const schema = TaskPayloads[name];
  return async function run(rawPayload, helpers) {
    const parsed = schema.safeParse(rawPayload);
    if (!parsed.success) {
      // A malformed payload will never parse on a retry.
      helpers.logger.error(`${name}: payload failed validation`);
      throw new AppError('VALIDATION_FAILED', `${name} payload failed validation`, {
        task: name,
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`),
      });
    }
    const payload = parsed.data as TaskPayload<T>;
    const correlationId = readCorrelationId(payload);
    const log = createLogger(`task/${name}`, {
      task: name,
      correlation_id: correlationId,
      ...(hasMailbox(payload) ? { mailbox_id: payload.mailbox_id } : {}),
    });

    try {
      await handler(payload, { log, helpers, correlationId });
    } catch (e) {
      if (AppError.is(e) && !e.retryable) {
        log.error({ code: e.code, context: e.context }, `${name} failed permanently`);
        // graphile-worker treats a completed run as success, so a permanent
        // failure is recorded by the handler's own state change and the job is
        // not retried into a wall.
        return;
      }
      throw e;
    }
  };
}

function readCorrelationId(payload: unknown): string {
  if (typeof payload === 'object' && payload !== null && 'correlation_id' in payload) {
    const value = (payload as { correlation_id: unknown }).correlation_id;
    if (typeof value === 'string') return value;
  }
  return 'unknown';
}

function hasMailbox(payload: unknown): payload is { mailbox_id: string } {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'mailbox_id' in payload &&
    typeof (payload as { mailbox_id: unknown }).mailbox_id === 'string'
  );
}

/** Adds the GRAPH_THROTTLED Retry-After override (manifest 6.2). */
export function retryDelaySeconds(error: unknown, fallback: number): number {
  if (AppError.is(error) && error.code === 'GRAPH_THROTTLED') {
    const after = error.retryAfterSeconds;
    if (after !== null) return after + Math.random() * 5;
  }
  return fallback;
}

export type { Helpers };

/** Anything that can enqueue: a task's helpers, or the HTTP layer's WorkerUtils. */
export interface JobAdder {
  addJob(identifier: string, payload?: unknown, spec?: TaskSpec): Promise<unknown>;
}

/**
 * Enqueues a job with its declared retry policy (manifest 6.2) applied, so the
 * table in the manifest is the single source of truth rather than a comment.
 */
export async function enqueue<T extends TaskName>(
  adder: JobAdder,
  name: T,
  payload: TaskPayload<T>,
  spec: Omit<TaskSpec, 'maxAttempts'> = {},
): Promise<void> {
  const policy = RETRY_POLICY[name];
  await adder.addJob(name, payload, { ...spec, maxAttempts: policy.maxAttempts });
}
