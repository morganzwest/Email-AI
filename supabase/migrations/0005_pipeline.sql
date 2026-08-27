-- 0005_pipeline.sql
-- Manifest section 5.6. routing_decision, action_item, feedback_event,
-- folder_sender_stat.

create table routing_decision (
  id                   uuid primary key default gen_random_uuid(),
  mailbox_id           uuid not null references mailbox(id) on delete cascade,
  message_id           uuid not null,
  correlation_id       text,

  terminating_stage    text not null
    check (terminating_stage in ('rule','vector','llm','escalation')),
  rule_fired           text,
  model                text,
  prompt_version       text,

  proposed_folder_id   uuid references mail_folder(id) on delete set null,
  folder_confidence    numeric(4,3),
  proposed_categories  text[] not null default '{}',
  category_confidence  numeric(4,3),
  vector_top_folder_id uuid references mail_folder(id) on delete set null,
  vector_top_score     numeric(5,4),
  vector_margin        numeric(5,4),
  agreement            boolean,

  requires_action      boolean not null default false,
  action_type          text,
  action_summary       text,
  response_required    boolean not null default false,
  urgency              text check (urgency in ('low','normal','high','critical')),
  deadline_on          date,
  reasoning            text,

  input_tokens         int,
  cached_tokens        int,
  output_tokens        int,
  latency_ms           int,
  outcome              text not null default 'pending'
    check (outcome in ('pending','committed','deferred','review','suppressed','shadow','failed','undone')),
  committed_at         timestamptz,
  undone_at            timestamptz,
  created_at           timestamptz not null default now()
);
create index routing_decision_queue_idx   on routing_decision (mailbox_id, outcome, created_at desc);
create index routing_decision_message_idx on routing_decision (mailbox_id, message_id);

create table action_item (
  id              uuid primary key default gen_random_uuid(),
  mailbox_id      uuid not null references mailbox(id) on delete cascade,
  message_id      uuid not null,
  conversation_id text,
  type            text not null
    check (type in ('respond','review','approve','schedule','delegate','fyi')),
  summary         text not null,
  due_on          date,
  urgency         text not null default 'normal'
    check (urgency in ('low','normal','high','critical')),
  status          text not null default 'open'
    check (status in ('open','in_progress','done','dismissed')),
  snoozed_until   timestamptz,
  closed_at       timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- One open action per message; re-classification updates rather than duplicates.
  unique (mailbox_id, message_id)
);
create index action_item_open_idx on action_item (mailbox_id, status, urgency, due_on)
  where status in ('open','in_progress');

create table feedback_event (
  id           uuid primary key default gen_random_uuid(),
  mailbox_id   uuid not null references mailbox(id) on delete cascade,
  message_id   uuid,
  kind         text not null check (kind in (
    'folder_correction','category_correction','action_dismissed','action_completed',
    'draft_edited','draft_discarded','draft_accepted','folder_purpose_edited','style_overridden')),
  system_value jsonb,
  user_value   jsonb,
  applied_at   timestamptz,
  created_at   timestamptz not null default now()
);
create index feedback_unapplied_idx on feedback_event (mailbox_id, kind) where applied_at is null;

-- Materialised sender statistics. Rebuilt incrementally on ingest, fully on
-- profile refresh. Rule R4 and R5 read it through sender_purity().
create table folder_sender_stat (
  mailbox_id   uuid not null references mailbox(id) on delete cascade,
  folder_id    uuid not null references mail_folder(id) on delete cascade,
  scope        text not null check (scope in ('domain','address')),
  key          citext not null,
  n            int not null default 0,
  last_seen_at timestamptz,
  primary key (mailbox_id, folder_id, scope, key)
);
create index folder_sender_key_idx on folder_sender_stat (mailbox_id, scope, key);
