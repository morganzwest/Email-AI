-- 0012_worker_enqueue_grants.sql
--
-- graphile-worker 0.16 enables row-level security on its private tables. The
-- web app enqueues jobs in the same transaction as its row writes (manifest
-- 12.2), and as app_web it cannot bypass RLS, so add_job fails with
-- "new row violates row-level security policy for table _private_tasks"
-- unless it is granted explicit policies.
--
-- The policies below are permissive because the queue is not tenant data: job
-- payloads carry ids only, never message content (manifest 16). They are
-- deliberately narrow on verb: app_web may enqueue and read its own work, and
-- may not delete a job, which is the worker's business.
--
-- This replaces the function introduced in 0010. The worker calls it on boot,
-- after the runner has installed its schema.

create or replace function grant_worker_enqueue_to_web() returns void
language plpgsql
set search_path = public
as $$
declare t text;
begin
  if not exists (select 1 from pg_namespace where nspname = 'graphile_worker') then
    return;
  end if;

  execute 'grant usage on schema graphile_worker to app_web';
  execute 'grant execute on all functions in schema graphile_worker to app_web';
  execute 'grant select, insert, update on all tables in schema graphile_worker to app_web';
  execute 'grant usage, select on all sequences in schema graphile_worker to app_web';

  foreach t in array array['_private_tasks', '_private_jobs', '_private_job_queues'] loop
    -- Re-runnable: the worker calls this on every boot.
    execute format('drop policy if exists app_web_enqueue_insert on graphile_worker.%I', t);
    execute format('drop policy if exists app_web_enqueue_select on graphile_worker.%I', t);
    execute format('drop policy if exists app_web_enqueue_update on graphile_worker.%I', t);

    execute format(
      'create policy app_web_enqueue_insert on graphile_worker.%I for insert to app_web with check (true)', t);
    execute format(
      'create policy app_web_enqueue_select on graphile_worker.%I for select to app_web using (true)', t);
    -- job_key_mode preserve_run_at updates an existing row rather than inserting.
    execute format(
      'create policy app_web_enqueue_update on graphile_worker.%I for update to app_web using (true) with check (true)', t);
  end loop;
end $$;
