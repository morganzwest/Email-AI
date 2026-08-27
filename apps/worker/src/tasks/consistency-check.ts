/**
 * Manifest task 5.6. Detects orphaned folder ids, decisions without messages,
 * and drafts without a Graph counterpart. Reports; it does not repair, because
 * a silent repair hides the bug that produced the inconsistency.
 */
import type { TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

async function run(_payload: TaskPayload<'consistency-check'>, ctx: TaskContext): Promise<void> {
  const findings = await sql<{ finding: string; mailbox_id: string; entity_id: string }[]>`
    select finding, mailbox_id, entity_id from consistency_report()`;

  const byKind = new Map<string, number>();
  for (const f of findings) byKind.set(f.finding, (byKind.get(f.finding) ?? 0) + 1);

  if (findings.length > 0) {
    ctx.log.error({ findings: Object.fromEntries(byKind) }, 'consistency check found inconsistencies');
  } else {
    ctx.log.info('consistency check clean');
  }
}

export default defineTask('consistency-check', run);
