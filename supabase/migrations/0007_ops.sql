-- 0007_ops.sql
-- Manifest section 5.8. Sync, subscriptions, call logs, usage, audit.

create table sync_state (
  id                   uuid primary key default gen_random_uuid(),
  mailbox_id           uuid not null references mailbox(id) on delete cascade,
  scope                text not null,          -- 'folders' or 'folder:<graph_id>'
  delta_link           text,
  last_run_at          timestamptz,
  last_success_at      timestamptz,
  consecutive_failures int not null default 0,
  last_error           text,
  unique (mailbox_id, scope)
);

create table graph_subscription (
  id                   uuid primary key default gen_random_uuid(),
  mailbox_id           uuid not null references mailbox(id) on delete cascade,
  subscription_id      text not null unique,
  resource             text not null,
  client_state_hash    text not null,
  expires_at           timestamptz not null,
  status               text not null default 'active'
    check (status in ('active','expired','removed','failed')),
  last_notification_at timestamptz,
  renewed_at           timestamptz,
  created_at           timestamptz not null default now()
);
create index graph_subscription_renew_idx on graph_subscription (expires_at) where status = 'active';
create index graph_subscription_mailbox_idx on graph_subscription (mailbox_id);

create table graph_call_log (
  id             bigserial primary key,
  mailbox_id     uuid,
  correlation_id text,
  method         text not null,
  path           text not null,
  status         int,
  duration_ms    int,
  throttled      boolean not null default false,
  retry_after_s  int,
  request_id     text,
  created_at     timestamptz not null default now()
);
create index graph_call_log_time_idx on graph_call_log (created_at desc);
create index graph_call_log_mailbox_idx on graph_call_log (mailbox_id, created_at desc);

create table llm_call_log (
  id                  bigserial primary key,
  mailbox_id          uuid,
  correlation_id      text,
  purpose             text not null,
  model               text not null,
  prompt_version      text not null,
  input_tokens        int,
  cached_read_tokens  int,
  cached_write_tokens int,
  output_tokens       int,
  cost_usd            numeric(10,6),
  duration_ms         int,
  ok                  boolean not null default true,
  error_code          text,
  created_at          timestamptz not null default now()
);
create index llm_call_log_time_idx on llm_call_log (mailbox_id, created_at desc);

create table usage_counter (
  mailbox_id uuid not null references mailbox(id) on delete cascade,
  day        date not null,
  metric     text not null check (metric in ('tokens','moves','drafts','graph_calls')),
  value      bigint not null default 0,
  primary key (mailbox_id, day, metric)
);

-- Hourly caps (manifest 8.7) and the Graph sliding window (manifest 7.2) need a
-- finer bucket than the daily counter above.
create table usage_window (
  mailbox_id  uuid not null references mailbox(id) on delete cascade,
  metric      text not null check (metric in ('moves','drafts','graph_calls')),
  window_start timestamptz not null,
  value       bigint not null default 0,
  primary key (mailbox_id, metric, window_start)
);
create index usage_window_prune_idx on usage_window (window_start);

create table audit_log (
  id          bigserial primary key,
  mailbox_id  uuid not null references mailbox(id) on delete cascade,
  actor       text not null check (actor in ('system','user')),
  action      text not null,
  entity_type text not null,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  reversible  boolean not null default false,
  reversed_at timestamptz,
  created_at  timestamptz not null default now()
);
create index audit_log_mailbox_idx on audit_log (mailbox_id, created_at desc);

-- Every Graph mutation writes an audit_log row in the same transaction as the
-- local state change. audit_log.before and after carry ids and enum values
-- only, never message content (manifest 16).
