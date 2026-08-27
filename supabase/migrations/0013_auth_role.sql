-- 0013_auth_role.sql
--
-- A third application role, app_auth, for Better Auth's own connection pool.
--
-- Why it exists: manifest 5.9 requires that app_web can never read the
-- "account" table, where the encrypted Graph tokens live. But Better Auth
-- must read and write that table on every sign-in and session check. Pointing
-- Better Auth at app_web would force a policy that reopens the table to the
-- web role, quietly discarding the property 5.9 protects. app_auth resolves
-- the conflict: it holds grants on exactly the four Better Auth tables and
-- nothing else, so a leaked auth connection string yields no mail, and a
-- leaked web connection string still yields no tokens.

do $$
begin
  if not exists (select from pg_roles where rolname = 'app_auth') then
    execute format('create role app_auth login password %L',
                   coalesce(current_setting('mailtriage.app_auth_password', true), 'change-me'));
  end if;
end $$;

alter role app_auth nobypassrls;
grant usage on schema public to app_auth;

-- The whole surface app_auth can reach.
grant select, insert, update, delete on "user", "session", "account", "verification" to app_auth;

-- "account" carries forced RLS with deliberately no policies (0002), which
-- also blocks app_auth. This policy opens it to app_auth alone; app_web still
-- has neither grant nor policy, and the account_no_plaintext_tokens check
-- constraint still refuses any row carrying an unsealed token.
create policy account_auth_rw on "account"
  for all to app_auth using (true) with check (true);

-- With Better Auth moved off the web pool, the web role no longer needs the
-- auth tables at all. "session" holds live session tokens and "verification"
-- holds one-time secrets, so the default-privilege grants from 0001 are wider
-- than anything the web app uses; close them.
revoke all on "user", "session", "account", "verification" from app_web;
