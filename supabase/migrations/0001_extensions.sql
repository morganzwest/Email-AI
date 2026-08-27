-- 0001_extensions.sql
-- Manifest section 5.2. Extensions, application roles, and default grants.
-- Forward-only: to change anything here, write a new migration.

create extension if not exists vector;
create extension if not exists citext;
create extension if not exists pgcrypto;
create extension if not exists pg_trgm;

-- Roles. Supabase's postgres role owns objects; these two are what the apps
-- connect as. Passwords are supplied by the deploy pipeline, never committed.
do $$
begin
  if not exists (select from pg_roles where rolname = 'app_web') then
    execute format('create role app_web login password %L',
                   coalesce(current_setting('mailtriage.app_web_password', true), 'change-me'));
  end if;
  if not exists (select from pg_roles where rolname = 'app_worker') then
    execute format('create role app_worker login password %L',
                   coalesce(current_setting('mailtriage.app_worker_password', true), 'change-me'));
  end if;
end $$;

grant usage on schema public to app_web, app_worker;

alter default privileges in schema public
  grant select, insert, update, delete on tables to app_web, app_worker;
alter default privileges in schema public
  grant usage, select on sequences to app_web, app_worker;

-- app_worker is the only role permitted to bypass RLS.
alter role app_worker bypassrls;
-- app_web must never have it.
alter role app_web nobypassrls;
