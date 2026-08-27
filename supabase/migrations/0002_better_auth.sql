-- 0002_better_auth.sql
-- Manifest section 5.3.
--
-- The four tables below are the output of `npx @better-auth/cli generate` for
-- the Postgres adapter with the Microsoft social provider enabled. They are
-- reproduced here so `supabase db reset` is self-contained. Do not hand-edit
-- them: regenerate with the CLI and diff, then write a new migration.

create table "user" (
  "id"            text primary key,
  "name"          text not null,
  "email"         text not null unique,
  "emailVerified" boolean not null default false,
  "image"         text,
  "createdAt"     timestamptz not null default now(),
  "updatedAt"     timestamptz not null default now()
);

create table "session" (
  "id"        text primary key,
  "expiresAt" timestamptz not null,
  "token"     text not null unique,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "ipAddress" text,
  "userAgent" text,
  "userId"    text not null references "user"("id") on delete cascade
);
create index session_user_idx on "session" ("userId");

create table "account" (
  "id"                    text primary key,
  "accountId"             text not null,
  "providerId"            text not null,
  "userId"                text not null references "user"("id") on delete cascade,
  "accessToken"           text,
  "refreshToken"          text,
  "idToken"               text,
  "accessTokenExpiresAt"  timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope"                 text,
  "password"              text,
  "createdAt"             timestamptz not null default now(),
  "updatedAt"             timestamptz not null default now()
);
create index account_user_idx on "account" ("userId");
create unique index account_provider_idx on "account" ("providerId", "accountId");

create table "verification" (
  "id"         text primary key,
  "identifier" text not null,
  "value"      text not null,
  "expiresAt"  timestamptz not null,
  "createdAt"  timestamptz not null default now(),
  "updatedAt"  timestamptz not null default now()
);
create index verification_identifier_idx on "verification" ("identifier");

-- --- Delta: encrypted token custody -------------------------------------
-- Better Auth's plaintext token columns are never used. Tokens live in the
-- _enc columns as AES-256-GCM envelopes (manifest 7.3).

alter table "account"
  add column if not exists access_token_enc  bytea,
  add column if not exists refresh_token_enc bytea,
  add column if not exists token_expires_at  timestamptz,
  add column if not exists token_version     int not null default 0,
  add column if not exists token_status      text not null default 'active'
    check (token_status in ('active','refresh_failed','revoked'));

-- The application nulls the plaintext columns on write; this asserts it.
alter table "account"
  add constraint account_no_plaintext_tokens
  check ("accessToken" is null and "refreshToken" is null);

alter table "account" enable row level security;
alter table "account" force row level security;
-- Deliberately no policies: app_web can never read this table.
revoke all on "account" from app_web;
