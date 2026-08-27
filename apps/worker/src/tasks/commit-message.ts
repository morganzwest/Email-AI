/**
 * Manifest 8.7. Thin: validation, then the commit service. All the state checks
 * and Graph mutations live in pipeline/commit.ts.
 */
import type { TaskPayload } from '@mailtriage/contracts';
import { createGraphClient } from '../graph/client.ts';
import { commitMessage } from '../pipeline/commit.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

async function run(payload: TaskPayload<'commit-message'>, ctx: TaskContext): Promise<void> {
  const graph = createGraphClient(payload.mailbox_id, payload.correlation_id);
  const result = await commitMessage(graph, {
    mailboxId: payload.mailbox_id,
    messageId: payload.message_id,
    decisionId: payload.decision_id,
    correlationId: payload.correlation_id,
  });
  ctx.log.info(
    {
      message_id: payload.message_id,
      outcome: result.outcome,
      moved: result.moved,
      categories: result.categoriesApplied.length,
      reason: result.reason,
    },
    'commit finished',
  );
}

export default defineTask('commit-message', run);
