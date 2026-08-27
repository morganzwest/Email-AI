/**
 * Manifest 12.2. Actions that require worker execution enqueue a job in the
 * same transaction as their row write, which is the whole reason the queue
 * lives in Postgres.
 *
 * The web app never calls Graph or Anthropic directly; it only asks the worker
 * to do so.
 */
import 'server-only';
import { RETRY_POLICY, toJson, type TaskName, type TaskPayload } from '@mailtriage/contracts';
import type { Sql } from './db.ts';

export async function enqueueFromAction<T extends TaskName>(
  tx: Sql,
  name: T,
  payload: TaskPayload<T>,
  jobKey?: string,
): Promise<void> {
  // add_job takes json, not jsonb, and the driver sends jsonb. Without the cast
  // Postgres cannot resolve the overload and every enqueue fails at runtime.
  await tx`
    select graphile_worker.add_job(
      ${name},
      payload => ${tx.json(toJson(payload))}::json,
      job_key => ${jobKey ?? null},
      job_key_mode => 'preserve_run_at',
      max_attempts => ${RETRY_POLICY[name].maxAttempts}
    )`;
}

/** Correlation ids minted in the web app are tagged so they are distinguishable. */
export function actionCorrelationId(action: string): string {
  return `action-${action}-${Math.random().toString(16).slice(2, 10)}`;
}
