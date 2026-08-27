/**
 * Manifest 12.2: Server Actions enqueue a job in the same transaction as their
 * row write. That only works if app_web can call add_job, which graphile-worker
 * does not permit by default because its private tables carry RLS.
 *
 * This is the regression test for migration 0012. Without it the failure is
 * invisible until a user clicks something in production.
 */
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ADMIN_URL = process.env['INTEGRATION_DATABASE_URL'];
const WEB_URL = process.env['INTEGRATION_DATABASE_URL_WEB'];
const suite = ADMIN_URL && WEB_URL ? describe : describe.skip;

suite('the web app can enqueue worker jobs', () => {
  let admin: postgres.Sql;
  let web: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL ?? '', { max: 2, onnotice: () => {} });
    web = postgres(WEB_URL ?? '', { max: 2, onnotice: () => {} });
    // The worker calls this on boot; the test does the same so the suite does
    // not depend on a worker having run first.
    await admin`select grant_worker_enqueue_to_web()`;
    await admin`delete from graphile_worker._private_jobs where key like 'test:%'`;
  });

  afterAll(async () => {
    await admin`delete from graphile_worker._private_jobs where key like 'test:%'`;
    await admin.end();
    await web.end();
  });

  it('enqueues a job as app_web', async () => {
    await web`
      select graphile_worker.add_job(
        'classify-message',
        payload => ${web.json({ mailbox_id: 'test-mailbox', correlation_id: 'test-corr-1' })}::json,
        job_key => 'test:one',
        job_key_mode => 'preserve_run_at',
        max_attempts => 3)`;

    const [row] = await admin<{ task_identifier: string; max_attempts: number }[]>`
      select task_identifier, max_attempts from graphile_worker.jobs where key = 'test:one'`;
    expect(row?.task_identifier).toBe('classify-message');
    expect(row?.max_attempts).toBe(3);
  });

  it('collapses a duplicate enqueue onto one job via the job key', async () => {
    for (const _ of [1, 2, 3]) {
      await web`
        select graphile_worker.add_job(
          'commit-message',
          payload => ${web.json({ mailbox_id: 'test-mailbox', correlation_id: 'test-corr-2' })}::json,
          job_key => 'test:dup',
          job_key_mode => 'preserve_run_at',
          max_attempts => 5)`;
    }
    const rows = await admin`select id from graphile_worker.jobs where key = 'test:dup'`;
    expect(rows).toHaveLength(1);
  });

  it("does not let app_web delete a job: cancelling work is the worker's business", async () => {
    await expect(web`delete from graphile_worker._private_jobs`).rejects.toThrow(
      /permission denied/i,
    );
  });

  it('lets the worker cancel every pending job for one mailbox', async () => {
    await web`
      select graphile_worker.add_job(
        'ingest-message',
        payload => ${web.json({ mailbox_id: 'test-doomed', correlation_id: 'test-corr-3' })}::json,
        job_key => 'test:doomed',
        job_key_mode => 'preserve_run_at')`;

    const cancelled = await admin<{ id: string }[]>`
      delete from graphile_worker._private_jobs
       where payload->>'mailbox_id' = 'test-doomed' and locked_at is null
       returning id`;
    expect(cancelled).toHaveLength(1);
  });
});
