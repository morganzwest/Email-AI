/**
 * Worker entrypoint. Boots the Hono webhook server and the graphile-worker
 * runner in one always-on process (manifest 2 and 5.11).
 */
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { makeWorkerUtils, run as runWorker, type Task } from 'graphile-worker';
import { TASK_NAMES, type TaskName } from '@mailtriage/contracts';
import { env } from './env.ts';
import { healthRoute } from './http/health.ts';
import { lifecycleRoute } from './http/lifecycle.ts';
import { notificationsRoute } from './http/notifications.ts';
import { createLogger } from './obs/logger.ts';
import { startTracing, stopTracing } from './obs/tracing.ts';

import bootstrapMailbox from './tasks/bootstrap-mailbox.ts';
import linkMailbox from './tasks/link-mailbox.ts';
import disconnectMailbox from './tasks/disconnect-mailbox.ts';
import undoAction from './tasks/undo-action.ts';
import backfillPage from './tasks/backfill-page.ts';
import ingestMessage from './tasks/ingest-message.ts';
import classifyMessage from './tasks/classify-message.ts';
import commitMessageTask from './tasks/commit-message.ts';
import generateDraft from './tasks/generate-draft.ts';
import profileFolder from './tasks/profile-folder.ts';
import profileFolders from './tasks/profile-folders.ts';
import rebuildStyle from './tasks/rebuild-style.ts';
import reconcileDelta from './tasks/reconcile-delta.ts';
import renewSubscriptions from './tasks/renew-subscriptions.ts';
import purgeBodies from './tasks/purge-bodies.ts';
import sweepDeferredMoves from './tasks/sweep-deferred-moves.ts';
import consistencyCheck from './tasks/consistency-check.ts';

const log = createLogger('index');

/** Every queue task, registered under the exact name in its filename. */
export const taskList: Record<TaskName, Task> = {
  'bootstrap-mailbox': bootstrapMailbox,
  'link-mailbox': linkMailbox,
  'disconnect-mailbox': disconnectMailbox,
  'undo-action': undoAction,
  'backfill-page': backfillPage,
  'ingest-message': ingestMessage,
  'classify-message': classifyMessage,
  'commit-message': commitMessageTask,
  'generate-draft': generateDraft,
  'profile-folder': profileFolder,
  'profile-folders': profileFolders,
  'rebuild-style': rebuildStyle,
  'reconcile-delta': reconcileDelta,
  'renew-subscriptions': renewSubscriptions,
  'purge-bodies': purgeBodies,
  'sweep-deferred-moves': sweepDeferredMoves,
  'consistency-check': consistencyCheck,
};

/** Manifest 5.11: cron lives with the runner, and there is only one scheduler. */
const CRONTAB = [
  '*/15 * * * * reconcile-delta       ?max=1',
  '0    */6 * * * renew-subscriptions ?max=1',
  '30   2  * * * purge-bodies         ?max=1',
  '0    3  * * 0 rebuild-style        ?max=1',
  '0    4  * * 0 profile-folders      ?max=1',
  '*/10 * * * * sweep-deferred-moves  ?max=1',
  '0    5  * * * consistency-check    ?max=1',
].join('\n');

async function main(): Promise<void> {
  startTracing();

  // Registration mismatches are a boot-time failure, not a runtime surprise.
  for (const name of TASK_NAMES) {
    if (!(name in taskList)) throw new Error(`Task ${name} is declared but not registered`);
  }

  const connectionString = env.DATABASE_URL_WORKER;
  const workerUtils = await makeWorkerUtils({ connectionString });
  await workerUtils.migrate();
  // The web app enqueues jobs in the same transaction as its row writes, which
  // needs rights on the schema the runner has just installed (migration 0010).
  await workerUtils.withPgClient(async (client) => {
    await client.query('select grant_worker_enqueue_to_web()');
  });

  const runner = await runWorker({
    connectionString,
    concurrency: env.WORKER_CONCURRENCY,
    noHandleSignals: false,
    pollInterval: 1_000,
    taskList,
    crontab: CRONTAB,
  });

  const app = new Hono();
  app.route('/', healthRoute());
  app.route('/', notificationsRoute(workerUtils));
  app.route('/', lifecycleRoute(workerUtils));

  const server = serve({ fetch: app.fetch, port: env.PORT });
  log.info(
    { port: env.PORT, tasks: Object.keys(taskList).length, concurrency: env.WORKER_CONCURRENCY },
    'worker started',
  );

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'shutting down');
    server.close();
    await runner.stop();
    await workerUtils.release();
    await stopTracing();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await runner.promise;
}

main().catch((e: unknown) => {
  log.error({ err: e instanceof Error ? e.message : String(e) }, 'worker failed to start');
  process.exit(1);
});
