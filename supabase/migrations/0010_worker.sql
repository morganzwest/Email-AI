-- 0010_worker.sql
-- Manifest section 5.11.
--
-- The graphile_worker schema is installed by the runner's own migration API on
-- worker boot, not by hand. This migration only grants the worker role the
-- rights it needs to install and use that schema, and records the cron
-- definitions for reference; the authoritative copy lives in
-- apps/worker/crontab, which the runner reads at boot.
--
--   */15 * * * * reconcile-delta       ?max=1
--   0    */6 * * * renew-subscriptions ?max=1
--   30   2  * * * purge-bodies         ?max=1
--   0    3  * * 0 rebuild-style        ?max=1
--   0    4  * * 0 profile-folders      ?max=1
--   */10 * * * * sweep-deferred-moves  ?max=1
--   0    5  * * * consistency-check    ?max=1

-- The runner creates its own schema on boot, so it needs CREATE on the database.
do $$
begin
  execute format('grant create on database %I to app_worker', current_database());
end $$;

-- app_web enqueues jobs from Server Actions in the same transaction as the row
-- write (manifest 12.2), so it needs execute on the enqueue function once the
-- worker has installed its schema. Applied by the worker after migration,
-- recorded here so the intent is visible in the migration history.
create or replace function grant_worker_enqueue_to_web() returns void
language plpgsql
set search_path = public
as $$
begin
  if exists (select 1 from pg_namespace where nspname = 'graphile_worker') then
    execute 'grant usage on schema graphile_worker to app_web';
    execute 'grant execute on all functions in schema graphile_worker to app_web';
    execute 'grant select, insert, update on all tables in schema graphile_worker to app_web';
  end if;
end $$;
